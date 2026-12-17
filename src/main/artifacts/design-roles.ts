/**
 * Who draws a design, as every MCP text says it (#1449).
 *
 * A task has two agents when Settings > Artifacts names a Design agent: its own agent, which
 * writes its code and asks for designs, and its Design agent, which draws them. The two may be
 * different agents and models, so the role is read from the calling session and never from an
 * agent's name. What a task's own agent reads when it has a Design agent (its tool descriptions,
 * the line its tool answers end on, its server instructions) comes from here, so those cannot
 * drift. The descriptions a drawer or an unset caller reads stay with each tool.
 *
 * The rule: a design the owner will review or pick from before it is built (a mockup, a design
 * canvas, a change or a fix to one) is the Design agent's. Anything else an agent makes is its own
 * to save: a report, a PDF, a screenshot, a page that shows its work. No artifact tool is refused.
 *
 * The wording was picked by measurement (`scripts/eval-design-routing.mjs`,
 * docs/integrations/mcp-server/design-routing.md): change it there first.
 *
 * Agent text, English (`i18n.md`). No imports, so the eval script and the tests load it as it is.
 */

/**
 * Who is calling:
 * - `drawer`: a Design agent's own session.
 * - `orchestrator`: any other caller in a project with a Design agent set.
 * - `unset`: no Design agent is set, so every agent draws its own designs, as before #1449.
 */
export type DesignRole = 'drawer' | 'orchestrator' | 'unset';

export function designRoleOf(caller: { isDesignAgent: boolean; designAgentSet: boolean }): DesignRole {
  if (caller.isDesignAgent) return 'drawer';
  return caller.designAgentSet ? 'orchestrator' : 'unset';
}

/** The call that reaches a task's Design agent, spelled once. */
export const DESIGN_SEND = 'kangentic_send_session_message with agent: "design"';

/** A rough sketch the owner picks from is a design too: the one case a small model drew in chat. */
const SKETCH_IS_A_DESIGN = 'A sketch, wireframe or side-by-side of options the owner will pick from is a design too, even a rough one: send it, never draw it in your reply.';

const DRAW_IT_YOURSELF = 'For a design or a mockup, only draw. Save the app\'s page as it is with kangentic_artifact_original, then change a copy with kangentic_artifact_save. Never edit code for it.';

/** The server instructions' line about designs, for one role. */
export function designInstructionsLine(role: DesignRole): string {
  if (role !== 'orchestrator') return DRAW_IT_YOURSELF;
  return `DESIGNS: this task has a Design agent, and it draws every design: a mockup, a design canvas, and any change or fix to one. You never draw a design or edit a canvas yourself. Send the request with ${DESIGN_SEND}, and the owner reviews the result in the task's Artifacts view. Save an artifact yourself only to file your own work, such as a report, a PDF or a screenshot. Never edit code for a design. ${SKETCH_IS_A_DESIGN}`;
}

/** The line every artifact tool's answer to an orchestrator ends on. */
export const ARTIFACT_ROUTING_LINE = `A design (a mockup, a canvas, a change to one) is drawn by the task's Design agent: ${DESIGN_SEND}.`;

/** The same, after an orchestrator saved a canvas or took an Original: the two shapes that are only ever designs. */
export const DESIGN_SAVED_ROUTING_LINE = `You saved a design yourself. From here, send every change to it to the task's Design agent: ${DESIGN_SEND}.`;

/** The last line of kangentic_artifact_read's answer to an orchestrator, in place of "copy the folder and change it". */
export const READ_ROUTING_LINE = `A saved version never changes. To change this design, send the change to the task's Design agent: ${DESIGN_SEND}.`;

/** The line an orchestrator's answer from an artifact tool ends on, or null for any other caller. */
export function artifactRoutingLine(role: DesignRole | null | undefined, savedDesign: boolean): string | null {
  if (role !== 'orchestrator') return null;
  return savedDesign ? DESIGN_SAVED_ROUTING_LINE : ARTIFACT_ROUTING_LINE;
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
  noTask: 'This session belongs to no task. Pass taskId to say whose Design agent gets the message.',
  otherProject: 'Your own task is in another project. Pass taskId to say which task\'s Design agent in this project gets the message.',
  takesNoSession: 'agent: "design" takes taskId and no sessionId: a task has one Design agent, and Kangentic finds it.',
  inToDo: (displayId: number): string => `Task #${displayId} is in To Do, where it has no folder for a Design agent to draw in. Move it out of To Do, then send again.`,
  inDone: (displayId: number): string => `Task #${displayId} is done, so its Design agent is not started. Move it out of Done, then send again.`,
} as const;

// --- Tool descriptions -----------------------------------------------------------------------

const SAVE_PATH_SHAPES = 'path is an .html file (saved as a page), one file of any other type (a picture, PDF, video, Markdown or other text, a Word, Excel or PowerPoint file, shown as it is), or a folder holding an index.html. A page is refused every fetch and connection to another origin, so inline its styles, scripts and images, or keep them in the folder.';

/** kangentic_artifact_save, as an orchestrator reads it: what it is for in its hands, then what it is not for. */
export const ORCHESTRATOR_SAVE_DESCRIPTION = [
  'Save your own work as one of the task\'s artifacts, where the owner sees it in the task\'s Artifacts view: a report, a PDF, a screenshot, a document, or an HTML page that shows what you did. It stays in the project, off the web.',
  `Do not use it for a design. A mockup, a design canvas with options to pick from, and any change or fix to one are drawn by the task's Design agent: send what you want with ${DESIGN_SEND}, and never write or edit a canvas yourself. A design is anything the owner reviews or picks from before it is built.`,
  SAVE_PATH_SHAPES,
  'Omit artifactId for a new artifact (name it); pass it to save the next version. This tool publishes nothing. Put a page on the web only when the owner asks for that.',
].join(' ');

/** Goes ahead of kangentic_artifact_original's own description for an orchestrator. */
export const ORCHESTRATOR_ORIGINAL_LEAD = `Starts a design from the app as it is now. Starting a design is the task's Design agent's work: send the request with ${DESIGN_SEND} instead, unless the owner told you to draw this one yourself.`;

/** Goes ahead of kangentic_artifact_kit's own description for an orchestrator. */
export const ORCHESTRATOR_KIT_LEAD = `Captures the app's styles and markup for a real drawing. Drawing a design is the task's Design agent's work: send the request with ${DESIGN_SEND} instead, unless the owner told you to draw this one yourself.`;

/** kangentic_artifact_read, as an orchestrator reads it. */
export const ORCHESTRATOR_READ_DESCRIPTION = `Find one version of a local artifact: the folder its files are in where you run, and for a canvas the boards its canvas.json lists. Read it to learn what was drawn, to quote it, or to record a signed-off design. Do not copy and edit a design: a change to a canvas goes to the task's Design agent with ${DESIGN_SEND}. A note the owner sends names the version it was made on; read that one.`;

/** Goes after kangentic_artifact_list's own description for an orchestrator. */
export const ORCHESTRATOR_LIST_TAIL = `To have a design changed, send the change to the task's Design agent with ${DESIGN_SEND}.`;

/** Goes ahead of kangentic_send_session_message's own description, per role. Empty where none is set. */
export function sendDescriptionLead(role: DesignRole): string {
  if (role === 'drawer') {
    return 'You are a Design agent, so this tool is not for you: a Design agent sends no messages, and a send from you is refused. The owner reads your canvas in the Artifacts view.';
  }
  if (role === 'unset') return '';
  return [
    'Two uses. First, have a design drawn or changed: pass agent: "design" and the message goes to the task\'s Design agent, the only agent that draws designs (a mockup, a design canvas, a change or fix to one).',
    'Write that message as a brief: what to draw, the open decisions by number, where the real screens are in the code or the app, and what to leave alone. Kangentic puts its design guide ahead of the first message a Design agent gets and one line about its job ahead of each, the one case where a message is not delivered exactly as written, so do not explain layout rules. It is one way: the Design agent does not answer you, and the owner reviews its work in the Artifacts view.',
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
  return `${which} "design" is the task's Design agent, which draws its designs: use it for any request to draw, mock up, change or fix a design or a canvas. With "design" the agent is started if it is not running and the message is never held. ${SKETCH_IS_A_DESIGN}`;
}

/** The send's `taskId` parameter. */
export const SEND_TASK_ID_PARAMETER = 'Task ID (numeric display ID like "42" or full UUID). The message goes to that task\'s running agent, or is held for its next one. With agent: "design" you may omit it to mean your own task.';
