/**
 * A message from a task's own agent to its Design agent (#1449), through
 * `kangentic_send_session_message` with `agent: "design"`.
 *
 * The task's agent asks for a design and the Design agent draws it, so this is how a column
 * that wants a design gets one without knowing which agent or model draws. It goes one way.
 * The message takes the path a note from the Artifacts view takes: the same start
 * (`designAgentSessionFor`), the same order (`inDeliveryOrder`, so a brief and a note never mix
 * in the agent's prompt), the same brief line and the same design guide record. What differs is
 * the paste, which the MCP server's send coordinator does, so its guards hold here too.
 */

import type { IpcContext } from '../ipc/ipc-context';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { designGuideInEffect } from '../../shared/artifacts/design-guide-changes';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { designAgentIsSet, designAgentIsUp, designAgentSessionFor, designAgentStarting, liveDesignAgentSessionId } from './design-agent';
import { designAgentBrief, forgetBriefing } from './design-agent-prompt';
import { guideDelivery } from './design-guide-delivery';
import { DESIGN_SEND_REFUSALS } from './design-roles';
import { closeTaskBuilds } from './local/artifact-builds';
import { deliveryInFlight, guideConversationOf, inDeliveryOrder } from './local/artifact-delivery';
import { buildBriefMessage, type WireframeBoard } from './local/artifact-messages';
import { designKitLineFor } from './local/design-kit';
import { designServeLineFor, joinDesignLines } from '../design-serve/design-serve';
import { newestCanvasBoards, wireframeBoardsOf } from './local/canvas-manifest-file';
import { artifactPlaceFor, artifactStoreFor } from './local/local-artifact-service';
import { agentPathsForProject } from '../remote/host-paths';
import type { Project } from '../../shared/types';

/** One message, ready to paste into a Design agent's session. */
export interface DesignAgentDelivery {
  sessionId: string;
  /** The message with the Design agent's brief line, and the design guide when its conversation lacks it. */
  text: string;
  /** The text is in the session: its brief and its guide are recorded as given. */
  landed(): void;
}

/** What the send tool needs of a task's Design agent. */
export interface DesignAgentGateway {
  /** Whether Settings names a Design agent for the project. */
  isSet(projectId: string): boolean;
  /** Why the task's Design agent cannot be sent a message, as a sentence for the sender, or null. */
  refusal(projectId: string, taskId: string): string | null;
  /** Whether it is running and past its start, so a message goes in now. */
  isUp(taskId: string): boolean;
  /** Its running session's id, or null when none runs (#1497). */
  liveSession(taskId: string): string | null;
  /**
   * Whether a start or a message is on its way to it: a start in progress, or a
   * delivery the Artifacts view or a send asked for that has not been pasted.
   * A wait for its turn keeps waiting while this holds.
   */
  arriving(projectId: string, taskId: string): boolean;
  /**
   * Paste one message into the task's Design agent, after every delivery asked for before it on
   * the task. The agent is started when none runs, and `paste` runs once it is at its input box.
   * Rejects with a `RefusalError` when the agent cannot start.
   */
  deliver<T>(target: { projectId: string; taskId: string; message: string }, paste: (delivery: DesignAgentDelivery) => Promise<T>): Promise<T>;
}

function sendRefusal(context: IpcContext, projectId: string, taskId: string): string | null {
  if (!designAgentIsSet(context, projectId)) return DESIGN_SEND_REFUSALS.noneSet;
  const repos = getProjectRepos(context, projectId);
  const task = repos.tasks.getById(taskId);
  // The tool resolved the task already. One deleted since is answered by the start.
  if (!task) return null;
  const laneRole = repos.swimlanes.getById(task.swimlane_id)?.role;
  if (laneRole === 'todo') return DESIGN_SEND_REFUSALS.inToDo(task.display_id);
  if (laneRole === 'done') return DESIGN_SEND_REFUSALS.inDone(task.display_id);
  return null;
}

/**
 * The wireframe boards of the task's newest canvas (#1488), so a brief that picks an option on one
 * carries the line that draws the pick real, as a note from the Artifacts view does.
 */
async function newestWireframeBoards(project: Project | undefined, taskId: string): Promise<WireframeBoard[]> {
  if (!project) return [];
  try {
    const store = artifactStoreFor(artifactPlaceFor(project.path, agentPathsForProject(project)));
    return wireframeBoardsOf(await newestCanvasBoards(store, taskId));
  } catch {
    // report-ok: the line only reminds the Design agent of the guide's wireframe rule. Without it the brief still sends, and the guide says the same
    return [];
  }
}

export function designAgentGateway(context: IpcContext): DesignAgentGateway {
  return {
    isSet: (projectId) => designAgentIsSet(context, projectId),
    refusal: (projectId, taskId) => sendRefusal(context, projectId, taskId),
    isUp: (taskId) => designAgentIsUp(context, taskId),
    liveSession: (taskId) => liveDesignAgentSessionId(context, taskId),
    arriving: (projectId, taskId) => designAgentStarting(taskId) || deliveryInFlight(projectId, taskId),
    deliver: (target, paste) => inDeliveryOrder(target.projectId, target.taskId, async () => {
      const sessionId = await designAgentSessionFor(context, target.projectId, target.taskId, 'send');
      if (!sessionId) throw new RefusalError(DESIGN_SEND_REFUSALS.noneSet);
      const guide = designGuideInEffect(context.configManager.load().artifacts);
      const guideNow = guideDelivery(target.projectId, sessionId, guide, guideConversationOf(context, sessionId));
      const project = context.projectRepo.getById(target.projectId);
      // Both read the project's files, on its host for a remote one, so they go together.
      const [kitLine, serveLine, wireframeBoards] = await Promise.all([
        designKitLineFor(project?.path),
        designServeLineFor(project?.path, target.taskId),
        newestWireframeBoards(project, target.taskId),
      ]);
      // Where the page to capture is served (#1495), beside what the kit already holds.
      const designKit = joinDesignLines(kitLine, serveLine);
      const text = buildBriefMessage(target.message, { brief: designAgentBrief(sessionId), guide: guideNow.guide, designKit, wireframeBoards });
      // Before the paste, whose confirmation can come after the agent's answering save.
      closeTaskBuilds(target.projectId, target.taskId);
      return paste({
        sessionId,
        text,
        landed: () => {
          forgetBriefing(sessionId);
          guideNow.delivered();
        },
      });
    }),
  };
}
