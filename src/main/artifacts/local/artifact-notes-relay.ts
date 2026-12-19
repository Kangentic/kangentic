/**
 * The owner's words about one saved version, relayed by the task's own agent (#1495) with
 * `kangentic_artifact_notes`. They take the Artifacts view's Send path (`sendArtifactMessage`), so
 * the Design agent gets the version's files and the wireframe line, the version keeps them as its
 * prompt, and the Timeline marks them as sent by the task's agent.
 *
 * The tool's handler decides who may relay (`artifact-commands.ts`). This decides whether the
 * task's Design agent can take it, in the words the design send uses (`design-agent-send.ts`).
 */

import type { IpcContext } from '../../ipc/ipc-context';
import type { Task } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { getProjectRepos } from '../../ipc/helpers/project-repos';
import { agentPathsForProject } from '../../remote/host-paths';
import { createChokepointReporter } from '../../analytics/handled-report';
import { designAgentSessionFor } from '../design-agent';
import { designAgentGateway } from '../design-agent-send';
import { drawingFolderFor } from '../drawing-folder';
import { sendArtifactMessage } from './artifact-delivery';
import { artifactPlaceFor, artifactStoreFor } from './local-artifact-service';

/** What the relay asks for: the owner's words, as one note on one version. */
export interface ArtifactNotesRelayInput {
  artifactId: string;
  version: number;
  notes: string;
}

/** Whether the Design agent has the words now, or gets them once its start finishes. */
export type ArtifactNotesRelayOutcome = 'sent' | 'starting';

const artifactNotesRelayReporter = createChokepointReporter('artifact_notes_relay');

/**
 * Send the owner's words to the task's Design agent as a note on `version`. Throws a
 * `RefusalError` naming why it cannot go. A Design agent that is not up yet is started and the
 * note goes once it is at its input box, so the calling agent's tool call does not wait on a
 * start that takes seconds.
 */
export async function relayArtifactNotes(
  context: IpcContext,
  projectId: string,
  task: Task,
  input: ArtifactNotesRelayInput,
): Promise<ArtifactNotesRelayOutcome> {
  const gateway = designAgentGateway(context);
  const refusal = gateway.refusal(projectId, task.id);
  if (refusal) throw new RefusalError(refusal);
  const project = context.projectRepo.getById(projectId);
  if (!project) throw new RefusalError('That project is no longer open.');
  const store = artifactStoreFor(artifactPlaceFor(project.path, agentPathsForProject(project)));
  const send = () => sendArtifactMessage(context, {
    projectId,
    projectPath: project.path,
    taskId: task.id,
    store,
    designAgentSession: () => designAgentSessionFor(context, projectId, task.id, 'send'),
    drawingFolder: () => {
      const current = getProjectRepos(context, projectId).tasks.getById(task.id);
      return current ? drawingFolderFor(current, project.path) : null;
    },
  }, {
    kind: 'notes',
    artifactId: input.artifactId,
    version: input.version,
    notes: [{ number: 1, board: null, text: input.notes }],
  }, { from: 'task_agent' });

  if (gateway.isUp(task.id)) {
    await send();
    return 'sent';
  }
  send().catch((error: unknown) => {
    // The caller was told the Design agent is starting. A start that fails takes the notes back
    // (`keepingPrompt`), and the owner sees no new version.
    artifactNotesRelayReporter.report(error, { tags: { stage: 'deliver_after_start' } });
    console.warn(`[DESIGN-AGENT] relayed notes for task #${task.display_id} were not delivered`);
  });
  return 'starting';
}
