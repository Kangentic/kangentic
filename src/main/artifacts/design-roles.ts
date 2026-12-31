/**
 * Who draws a design, as every MCP text says it (#1449, #1501).
 *
 * A task has two agents when Settings > Artifacts names a Design agent: its own agent, which
 * writes its code and asks for designs, and its Design agent, which draws them. The two may be
 * different agents and models, so the role is read from the calling session and never from an
 * agent's name. What a caller reads about designs (its tool descriptions, the line its tool
 * answers end on, its server instructions) comes from here, so the roles cannot drift. The
 * descriptions a drawer or an unset caller reads stay with each tool.
 *
 * The rule: a design the owner will review or pick from before it is built (a mockup, a design
 * canvas, a change or a fix to one) is the Design agent's. Anything else an agent makes is its own
 * to save: a report, a PDF, a screenshot, a page that shows its work. No artifact tool is refused.
 *
 * Messages flow down (#1501). Only a task's own agent briefs its Design agent. A session outside
 * the task (a Command Terminal, another task's agent) asks the task's agent, which plans the task
 * and decides what its Design agent gets.
 *
 * The wording was picked by measurement (`scripts/eval-design-routing.mjs`,
 * docs/integrations/mcp-server/design-routing.md): change it there first.
 *
 * Agent text, English (`i18n.md`). No imports, so the eval script and the tests load it as it is.
 */

/**
 * Who is calling:
 * - `drawer`: a Design agent's own session.
 * - `task_agent`: a task's own agent, in a project with a Design agent set. It briefs its task's Design agent.
 * - `outside`: a session with no task of its own (a Command Terminal, a client with no session), in
 *   a project with a Design agent set. It asks a task's agent for designs. A workflow's own agent
 *   gets a server with no send and no artifact tools (`buildWorkflowAgentMcpServer`).
 * - `unset`: no Design agent is set, so every agent draws its own designs, as before #1449.
 */
export type DesignRole = 'drawer' | 'task_agent' | 'outside' | 'unset';

export function designRoleOf(caller: { isDesignAgent: boolean; designAgentSet: boolean; hasOwnTask: boolean }): DesignRole {
  if (caller.isDesignAgent) return 'drawer';
  if (!caller.designAgentSet) return 'unset';
  return caller.hasOwnTask ? 'task_agent' : 'outside';
}

/** Whether this caller sends its designs on rather than drawing them. */
export function routesDesigns(role: DesignRole | null | undefined): boolean {
  return role === 'task_agent' || role === 'outside';
}

/** The call that reaches a task's Design agent, spelled once. */
export const DESIGN_SEND = 'kangentic_send_session_message with agent: "design"';

/** The send to a task's own agent, without its taskId. */
const TASK_AGENT_SEND_CALL = 'kangentic_send_session_message with agent: "task"';

/** The call that reaches a task's own agent from outside the task, spelled once. */
export const TASK_AGENT_SEND = `${TASK_AGENT_SEND_CALL} and that task's taskId`;

/** The tool that relays the owner's words on a saved version to the task's Design agent (#1495), spelled once. */
export const NOTES_TOOL = 'kangentic_artifact_notes';

/** The tool that keeps an owner's note as a rule in the design guide (#1510), spelled once. */
export const DESIGN_GUIDE_TOOL = 'kangentic_design_guide';

/** How a task's agent passes on what the owner said about a version, apart from a new brief. */
const RELAY_OWNER_NOTES = `Relay the owner's pick or notes on a saved version with ${NOTES_TOOL}.`;

/** A rough sketch the owner picks from is a design too: the one case a small model drew in chat. */
const SKETCH_IS_A_DESIGN = 'A sketch, wireframe or side-by-side of options the owner will pick from is a design too, even a rough one: send it, never draw it in your reply.';

const DRAW_IT_YOURSELF = 'For a design or a mockup, only draw. Save the app\'s page as it is with kangentic_artifact_original, then change a copy with kangentic_artifact_save. Never edit code for it.';

/** The server instructions' line about designs, for one role. */
export function designInstructionsLine(role: DesignRole): string {
  if (role === 'task_agent') {
    return `DESIGNS: this task has a Design agent, and it draws every design: a mockup, a design canvas, and any change or fix to one. You never draw a design or edit a canvas yourself. Send the request with ${DESIGN_SEND}, and the owner reviews the result in the task's Artifacts view. ${RELAY_OWNER_NOTES} Save an artifact yourself only to file your own work, such as a report, a PDF or a screenshot. Never edit code for a design. ${SKETCH_IS_A_DESIGN}`;
  }
  if (role === 'outside') {
    return `DESIGNS: each task here has a Design agent that draws its designs, and only the task's own agent briefs it. For a task's design (a mockup, a design canvas, a change or fix to one), send the request to that task's own agent with ${TASK_AGENT_SEND}, and it briefs its Design agent. You never draw a design or edit a canvas yourself. Save an artifact yourself only to file your own work, such as a report, a PDF or a screenshot. Never edit code for a design. ${SKETCH_IS_A_DESIGN}`;
  }
  return DRAW_IT_YOURSELF;
}

/** The line every artifact tool's answer to a task's agent ends on. */
export const ARTIFACT_ROUTING_LINE = `A design (a mockup, a canvas, a change to one) is drawn by the task's Design agent: ${DESIGN_SEND}.`;

/** The same, after a task's agent saved a canvas or took an Original: the two shapes that are only ever designs. */
export const DESIGN_SAVED_ROUTING_LINE = `You saved a design yourself. From here, send every change to it to the task's Design agent: ${DESIGN_SEND}.`;

/** The last line of kangentic_artifact_read's answer to a task's agent, in place of "copy the folder and change it". */
export const READ_ROUTING_LINE = `A saved version never changes. To change this design, send the change to the task's Design agent: ${DESIGN_SEND}. ${RELAY_OWNER_NOTES}`;

/** The line every artifact tool's answer to a session outside the task ends on. */
export const OUTSIDE_ARTIFACT_ROUTING_LINE = `A design (a mockup, a canvas, a change to one) is drawn by the task's Design agent, briefed by the task's own agent: ask that agent with ${TASK_AGENT_SEND}.`;

/** The same, after a session outside the task saved a canvas or took an Original. */
export const OUTSIDE_DESIGN_SAVED_ROUTING_LINE = `You saved a design yourself. From here, send every change to it to the task's own agent, which briefs its Design agent: ${TASK_AGENT_SEND}.`;

/** The last line of kangentic_artifact_read's answer to a session outside the task. */
export const OUTSIDE_READ_ROUTING_LINE = `A saved version never changes. To change this design, ask the task's own agent, which briefs its Design agent: ${TASK_AGENT_SEND}.`;

/** The line a caller's answer from an artifact tool ends on, or null for a caller that draws its own designs. */
export function artifactRoutingLine(role: DesignRole | null | undefined, savedDesign: boolean): string | null {
  if (role === 'task_agent') return savedDesign ? DESIGN_SAVED_ROUTING_LINE : ARTIFACT_ROUTING_LINE;
  if (role === 'outside') return savedDesign ? OUTSIDE_DESIGN_SAVED_ROUTING_LINE : OUTSIDE_ARTIFACT_ROUTING_LINE;
  return null;
}

/** The last line of kangentic_artifact_read's answer for a caller that sends its designs on, or null for one that draws. */
export function readRoutingLine(role: DesignRole | null | undefined): string | null {
  if (role === 'task_agent') return READ_ROUTING_LINE;
  if (role === 'outside') return OUTSIDE_READ_ROUTING_LINE;
  return null;
}

/** When a message reaches a Design agent: now, once its turn ends (`deliverWhen: "idle"`), or once it has started. */
export type DesignSendArrival = 'delivered' | 'after_turn' | 'starting';

/** What the sender is told once its message is on its way to a Design agent. */
export function designSendReply(displayId: number, arrival: DesignSendArrival): string {
  const agent = `Task #${displayId}'s Design agent`;
  const when = arrival === 'starting'
    ? `${agent} is starting, and gets your message when it is at its input box.`
    : arrival === 'after_turn'
      ? `${agent} gets your message when its turn ends.`
      : `${agent} has your message.`;
  return `${when} It draws and saves the canvas, and the owner reviews it in the task's Artifacts view and sends it notes there. Do not wait for it, check on it, or draw anything. Tell the owner the design is on its way.`;
}

/** Why a send to a Design agent cannot go, each a sentence the sender can act on. */
export const DESIGN_SEND_REFUSALS = {
  noneSet: 'No Design agent is set, so there is nobody to send this to. The owner chooses one in Settings, Artifacts. Until then, draw the design yourself with kangentic_artifact_original and kangentic_artifact_save.',
  fromDesignAgent: 'Refused: you are a Design agent, and a Design agent sends no messages. Draw what you were asked for and save it. The owner reads your canvas in the Artifacts view and sends you notes there.',
  noTask: `This session belongs to no task, and a task's Design agent takes briefs only from that task's own agent. Send your request to the task's own agent instead: ${TASK_AGENT_SEND}. It briefs its Design agent.`,
  otherProject: 'Your own task is in another project, and only a task\'s own agent briefs its Design agent. Leave taskId out and pass `project` naming your own task\'s project.',
  takesNoSession: 'agent: "design" takes taskId and no sessionId: a task has one Design agent, and Kangentic finds it.',
  // A string too: the design-routing eval fills it with its `{{task}}` placeholder.
  notYourTask: (displayId: number | string): string => `Refused: task #${displayId}'s Design agent takes briefs only from task #${displayId}'s own agent, which plans the task. Send your request to that agent instead: ${TASK_AGENT_SEND_CALL} and taskId "${displayId}", written as a request for it to brief its Design agent.`,
  inToDo: (displayId: number): string => `Task #${displayId} is in To Do, where it has no folder for a Design agent to draw in. Move it out of To Do, then send again.`,
  inDone: (displayId: number): string => `Task #${displayId} is done, so its Design agent is not started. Move it out of Done, then send again.`,
} as const;

// --- Tool descriptions -----------------------------------------------------------------------

const SAVE_PATH_SHAPES = 'path is an .html file (saved as a page), one file of any other type (a picture, PDF, video, Markdown or other text, a Word, Excel or PowerPoint file, shown as it is), or a folder holding an index.html. A page is refused every fetch and connection to another origin, so inline its styles, scripts and images, or keep them in the folder.';

const SAVE_OWN_WORK = 'Save your own work as one of the task\'s artifacts, where the owner sees it in the task\'s Artifacts view: a report, a PDF, a screenshot, a document, or an HTML page that shows what you did. It stays in the project, off the web.';

const SAVE_VERSIONS = 'Omit artifactId for a new artifact (name it); pass it to save the next version. This tool publishes nothing. Put a page on the web only when the owner asks for that.';

/** kangentic_artifact_save, as a task's agent reads it: what it is for in its hands, then what it is not for. */
export const TASK_AGENT_SAVE_DESCRIPTION = [
  SAVE_OWN_WORK,
  `Do not use it for a design. A mockup, a design canvas with options to pick from, and any change or fix to one are drawn by the task's Design agent: send what you want with ${DESIGN_SEND}, and never write or edit a canvas yourself. A design is anything the owner reviews or picks from before it is built.`,
  SAVE_PATH_SHAPES,
  SAVE_VERSIONS,
].join(' ');

/** kangentic_artifact_save, as a session outside the task reads it. */
export const OUTSIDE_SAVE_DESCRIPTION = [
  SAVE_OWN_WORK,
  `Do not use it for a design. A mockup, a design canvas with options to pick from, and any change or fix to one are drawn by the task's Design agent, which only the task's own agent briefs: ask that agent with ${TASK_AGENT_SEND}, and never write or edit a canvas yourself. A design is anything the owner reviews or picks from before it is built.`,
  SAVE_PATH_SHAPES,
  SAVE_VERSIONS,
].join(' ');

/** Goes ahead of kangentic_artifact_original's own description for a task's agent. */
const TASK_AGENT_ORIGINAL_LEAD = `Starts a design from the app as it is now. Starting a design is the task's Design agent's work: send the request with ${DESIGN_SEND} instead, unless the owner told you to draw this one yourself.`;

/** Goes ahead of kangentic_artifact_original's own description for a session outside the task. */
const OUTSIDE_ORIGINAL_LEAD = `Starts a design from the app as it is now. Starting a design is the task's Design agent's work, briefed by the task's own agent: ask that agent with ${TASK_AGENT_SEND} instead, unless the owner told you to draw this one yourself.`;

/** Goes ahead of kangentic_artifact_kit's own description for a task's agent. */
const TASK_AGENT_KIT_LEAD = `Captures the app's styles and markup for a real drawing. Drawing a design is the task's Design agent's work: send the request with ${DESIGN_SEND} instead, unless the owner told you to draw this one yourself.`;

/** Goes ahead of kangentic_artifact_kit's own description for a session outside the task. */
const OUTSIDE_KIT_LEAD = `Captures the app's styles and markup for a real drawing. Drawing a design is the task's Design agent's work, briefed by the task's own agent: ask that agent with ${TASK_AGENT_SEND} instead, unless the owner told you to draw this one yourself.`;

const READ_LEAD = 'Find one version of a local artifact: the folder its files are in where you run, and for a canvas the boards its canvas.json lists. Read it to learn what was drawn, to quote it, or to record a signed-off design.';

const READ_NOTE_VERSION = 'A note the owner sends names the version it was made on; read that one.';

/** kangentic_artifact_read, as a task's agent reads it. */
const TASK_AGENT_READ_DESCRIPTION = `${READ_LEAD} Do not copy and edit a design: a change to a canvas goes to the task's Design agent with ${DESIGN_SEND}. ${READ_NOTE_VERSION}`;

/** kangentic_artifact_read, as a session outside the task reads it. */
const OUTSIDE_READ_DESCRIPTION = `${READ_LEAD} Do not copy and edit a design: a change to a canvas goes to the task's own agent, which briefs its Design agent, with ${TASK_AGENT_SEND}. ${READ_NOTE_VERSION}`;

/** Goes after kangentic_artifact_list's own description for a task's agent. */
const TASK_AGENT_LIST_TAIL = `To have a design changed, send the change to the task's Design agent with ${DESIGN_SEND}.`;

/** Goes after kangentic_artifact_list's own description for a session outside the task. */
const OUTSIDE_LIST_TAIL = `To have a design changed, ask the task's own agent, which briefs its Design agent, with ${TASK_AGENT_SEND}.`;

/** The artifact tools' text for a caller that sends its designs on, or null for one that draws its own. */
export interface ArtifactToolTexts {
  saveDescription: string;
  originalLead: string;
  kitLead: string;
  readDescription: string;
  listTail: string;
}

export function artifactToolTexts(role: DesignRole): ArtifactToolTexts | null {
  if (role === 'task_agent') {
    return {
      saveDescription: TASK_AGENT_SAVE_DESCRIPTION,
      originalLead: TASK_AGENT_ORIGINAL_LEAD,
      kitLead: TASK_AGENT_KIT_LEAD,
      readDescription: TASK_AGENT_READ_DESCRIPTION,
      listTail: TASK_AGENT_LIST_TAIL,
    };
  }
  if (role === 'outside') {
    return {
      saveDescription: OUTSIDE_SAVE_DESCRIPTION,
      originalLead: OUTSIDE_ORIGINAL_LEAD,
      kitLead: OUTSIDE_KIT_LEAD,
      readDescription: OUTSIDE_READ_DESCRIPTION,
      listTail: OUTSIDE_LIST_TAIL,
    };
  }
  return null;
}

/** Goes ahead of kangentic_send_session_message's own description, per role. Empty where none is set. */
export function sendDescriptionLead(role: DesignRole): string {
  if (role === 'drawer') {
    return 'You are a Design agent, so this tool is not for you: a Design agent sends no messages, and a send from you is refused. The owner reads your canvas in the Artifacts view.';
  }
  if (role === 'unset') return '';
  if (role === 'outside') {
    return [
      'To have a task\'s design drawn or changed (a mockup, a design canvas, a change or fix to one), send the request to that task\'s own agent: agent: "task" (the default) and its taskId. That agent plans the task and briefs its Design agent; only it may.',
      'Write the request so the task\'s agent can act on it alone: what to draw or change, which canvas and option, and why.',
      'Otherwise, steer another task\'s agent, as follows.',
    ].join(' ');
  }
  return [
    'Two uses. First, have a design drawn or changed: pass agent: "design" and the message goes to your task\'s Design agent, the only agent that draws designs (a mockup, a design canvas, a change or fix to one).',
    'Write that message as a brief: what to draw, the open decisions by number, where the real screens are in the code or the app, and what to leave alone. Kangentic puts its design guide ahead of the first message a Design agent gets and one line about its job ahead of each, the one case where a message is not delivered exactly as written, so do not explain layout rules. It is one way: the Design agent does not answer you, and the owner reviews its work in the Artifacts view.',
    'A design for another task goes to that task\'s own agent (agent: "task"), which briefs its own Design agent.',
    'Second, steer another task\'s agent, as follows.',
  ].join(' ');
}

/** The send's `agent` parameter, per role. */
export function sendAgentParameter(role: DesignRole): string {
  const which = 'Which of the task\'s agents gets the message. "task" (default) is the task\'s own agent, the one that writes its code.';
  if (role === 'drawer') return `${which} A Design agent's send is refused either way.`;
  if (role === 'unset') {
    return `${which} "design" is the task's Design agent, which the owner sets in Settings, Artifacts. None is set now, so "design" is refused and you draw a design yourself with kangentic_artifact_original and kangentic_artifact_save.`;
  }
  if (role === 'outside') {
    return `${which} Send a task's design requests to "task": its own agent briefs its Design agent. "design" is the task's Design agent, which takes briefs only from that task's own agent. ${SKETCH_IS_A_DESIGN}`;
  }
  return `${which} "design" is your task's Design agent, which draws its designs: use it for any request to draw, mock up, change or fix a design or a canvas. With "design" the agent is started if it is not running and the message is never held. ${SKETCH_IS_A_DESIGN}`;
}

/** The send's `taskId` parameter, per role. */
export function sendTaskIdParameter(role: DesignRole): string {
  const base = 'Task ID (numeric display ID like "42" or full UUID). The message goes to that task\'s running agent, or is held for its next one.';
  return role === 'task_agent' ? `${base} With agent: "design" you may omit it to mean your own task.` : base;
}

/** kangentic_artifact_notes, as a caller that routes its designs reads it. Only a task's own agent may use it. */
export const NOTES_DESCRIPTION = [
  'Relay what the owner said about one saved version of a design to the task\'s Design agent: the option they picked, or their notes on it.',
  'The words go as a note on that version, the same as one the owner sends in the Artifacts view: the Design agent gets the version\'s files and draws the next version, and the owner sees the note on it marked as sent by you.',
  `Pass the owner's words as they wrote them. For a new design or a new brief, use ${DESIGN_SEND} instead. Only the task's own agent may relay.`,
].join(' ');

/**
 * kangentic_artifact_notes, per role. A caller that draws its own designs (a Design agent, or any
 * agent where none is set) reads the artifact tools as they always read, so it is told only that
 * the tool is not its own.
 */
export function notesDescription(role: DesignRole | undefined): string {
  if (role === 'task_agent') return NOTES_DESCRIPTION;
  // #1501: a session outside the task is never pointed at a Design agent, only at the task's own agent.
  if (role === 'outside') {
    return `Only a task's own agent relays the owner's pick or notes on a saved design version, and a call from you is refused. To pass the owner's words on, or to have a design drawn or changed, ask the task's own agent with ${TASK_AGENT_SEND}.`;
  }
  return 'Only a task\'s own agent uses this, to pass the owner\'s pick or notes on a saved design version to the agent that draws it. A call from you is refused.';
}

const GUIDE_TOOL_IS = 'The design guide is the set of rules every agent that draws a design gets, in every project. A rule says how a design is presented, never what one project looks like: "Put the recommended option first, after Current" is a rule, "The sidebar is 240px wide" is not.';

const GUIDE_TOOL_REWRITE = 'A rule is a rewrite, never the owner\'s words copied. Keep the lasting preference, and leave out option codes, screen, project and client names, paths and code. If nothing general is left, there is no rule.';

const GUIDE_TOOL_ACTIONS = 'The guide holds one rule per topic, and the latest preference wins, so compare yours with the whole guide first. "replace" rewrites the rule it extends or contradicts, whose opening words you pass as target: keep the parts that still hold. "drop" removes a rule the change makes pointless. "add" is only for a topic no rule covers. Then hold every other rule against your new one, and rewrite or drop each that now says otherwise, so no two rules ever disagree. "read" prints the guide in effect. One call makes one change, and its answer gives the guideVersion for the next, so wait for it. The guide is the place for this even when your own memory holds the preference. The owner is shown every change and can undo it.';

/** `kangentic_design_guide`'s description (#1510). `hasOwnTask` tells a task's agent from a Command Terminal where no Design agent is set. */
export function designGuideDescription(role: DesignRole, hasOwnTask: boolean): string {
  if (role === 'task_agent') {
    return `${GUIDE_TOOL_IS} "read" prints it. Only the task's Design agent changes it, from a note the owner sends on a design in the Artifacts view, and any other call from you is refused.`;
  }
  const when = role === 'drawer' || hasOwnTask
    ? 'Judge each note the owner sends on your artifact, in the same turn, and never ask them about it. A note about how the canvas is presented (its order, its size, how much detail it holds, how options compare) is a lasting preference even when it is about this canvas: save it as a rule, with the noteId the message gives for that note. A pick, feedback on the app being designed, and a request for this one design, such as more options on it, are not. A note that could be about the screens of the app itself, such as what its users will read or find, is about the app. "Add this to the design guide" always counts. When unsure, save nothing and keep drawing.'
    : 'Use it when the owner tells you in this terminal how designs should be presented, such as their order, size or amount of detail, without asking first. "Add this to the design guide" always counts. A request for one design is not a rule. It needs a message they typed in this turn, and takes no noteId. Call it with "read" first, since you were not given the guide.';
  return `${GUIDE_TOOL_IS} ${when} ${GUIDE_TOOL_REWRITE} ${GUIDE_TOOL_ACTIONS}`;
}

/** The notes tool's evaluation switch. It is never named in the routing text above. */
export const NOTES_FOR_EVALUATION_PARAMETER = 'For testing and evaluation runs only, never for real work. Lets a session outside the task relay straight to that task\'s Design agent. Each use is logged.';

/** What the relaying agent is told once the owner's words are on their way. */
export function notesRelayReply(displayId: number, version: number, artifactName: string, starting: boolean): string {
  const agent = `Task #${displayId}'s Design agent`;
  const when = starting
    ? `${agent} is starting, and gets the owner's words as notes on v${version} of "${artifactName}" when it is at its input box.`
    : `${agent} has the owner's words as notes on v${version} of "${artifactName}".`;
  return `${when} It draws the next version, and the owner sees it in the Artifacts view. Do not wait for it, check on it, or draw anything.`;
}

/** The send's evaluation switch. It is never named in the routing text above. */
export const SEND_FOR_EVALUATION_PARAMETER = 'For testing and evaluation runs only, never for real work. With agent: "design", lets a session outside the task send straight to that task\'s Design agent. Each use is logged.';
