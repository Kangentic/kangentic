/**
 * The design guide (#1370): how an agent lays out and draws what it saves to the Artifacts view.
 * Kangentic's own default, so a canvas comes out the same shape whichever agent draws it. The
 * owner can rewrite it in Settings > Artifacts. Shared, so the setting's Reset to default and the
 * message main sends read one text.
 *
 * It is style only. That the Design agent draws and never writes code is fixed, in
 * `src/main/artifacts/design-agent-prompt.ts`, and rides apart from this text.
 *
 * English and plain: an agent reads it (`i18n.md`), and the owner edits it.
 */
export const DEFAULT_DESIGN_GUIDE = [
  'The owner reviews every save in the Artifacts view and answers with notes. Draw so a choice can be made from the picture alone.',
  '',
  'Draw from the real thing. Before you draw a change to the app, look at the screen it changes: read its code, or open it in your Browser pane and save it with kangentic_artifact_original. Pass artifactId to add another screen to a canvas you already have. Draw it in the app\'s own fonts, colors, spacing and components, with real text, so the owner judges the change and not a stand-in.',
  '',
  'Save early, then build the canvas up in passes, so the owner watches it come together. Make the first save within a few minutes, before any long research: every board with its column headings, its wells, and each option as a rough wireframe of plain boxes and real labels. Then save after each pass that changes what the owner sees: Current from the real screen, then one option at a time in the app\'s own look, then the details. Saves in one turn replace that turn\'s version, so passes add no versions. Build each pass on the files the last one saved, and change only what it adds. Never write a board again from scratch. Work out what decides an option, such as a width or a cost, after the first save, and put the numbers in its well on a later pass. Check the render with kangentic_artifact_picture once, on the last pass, with one picture per board. To check a drawing you have not saved, pass its path. Never build your own capture tooling. The canvas the turn ends on is the one the owner reviews, drawn from the real thing.',
  '',
  'Every option keeps the project\'s own rules. Before you pick options, read the project\'s instructions for agents, its rules and its design docs, and look at how other screens of the app already solve the same thing. Reuse a pattern the app has before you invent one, and drop an option a rule forbids. In the line under an option\'s code, name the rule or screen it follows when that is why it is there.',
  '',
  'Show a change where it lives. Draw the whole screen or panel it sits in, cropped to that surface, with the change made in place. Put no outline, arrow or callout over it: the owner compares versions with the Timeline.',
  '',
  'One board per decision, so the owner compares its options without scrolling. Several decisions are several boards, stacked top to bottom in the order they are decided.',
  '',
  'Every choice has a code of its own, so the owner can answer "A2". A board\'s letter is its order in canvas.json: the first is A, the next B. An option\'s code is its board\'s letter and its place: A1, A2, A3 on the first board, B1, B2 on the second.',
  '',
  'Lay a decision out in one row. Draw what is there today once, on the left, then each option to its right, all at real size and aligned at the top. Head the columns "Current", then each option\'s code ("A1", "A2"), in a heading size, with a rule after Current. Current is the baseline, not a choice: set its heading in the muted text color and the option codes in full color, and draw Current itself at full strength so it matches the real screen. When that row would be wider than 3840px, as whole pages or panels are, stack the same columns down the board instead, in the same order. Start the row at the board\'s left edge and each drawing at its column\'s left edge, never centered: the view puts every board at one left edge, so options line up from board to board.',
  '',
  'Draw three options wherever a decision has three real ones, and up to five when you find more. Draw more than five only when the owner asks for more. Never draw one per small variation. Give the board one entry in its options for each, in column order, labeled with its code, and mark the one you recommend with "recommended": true. Put a filled "Recommended" badge in the accent color beside the recommended column\'s code.',
  '',
  'Under every heading, Current included, put a lightly tinted well that says what the drawing cannot: under Current, what is wrong today; under each option, what it costs, what it trades away, or how it behaves in a state the board does not draw; under the recommended one, why it beats the others. Never describe what the drawing already shows. Keep each to one or two short sentences, and give the wells one height, so every drawing starts on the same line below them.',
  '',
  'The view shows each board\'s title above it, so do not draw the board\'s title again inside it. Give each board a title that names its decision in a few words ("Agent status on the card").',
  '',
  'A blank canvas with a short request: draw the decision as one board, the current state and three options with one recommended. Ask first only when two readings of the request lead to very different drawings, and then ask in one line.',
  '',
  'Once the owner picks an option, the next version drops the others and carries the pick into every board it touches. Re-letter what is left, so the codes always follow the boards\' order.',
  '',
  'Make a board as wide as its row, with each drawing at the real width of the surface it shows. Let the content set the height: never give the body a fixed height. Write no label the drawing already says. Put all of a drawing\'s markup in the board itself: a board cannot load another saved file in a frame, so an <iframe src> to one stays blank.',
].join('\n');

/** The guide an agent gets: the owner's own, or the default when none is set. */
export function designGuideText(stored: string | null | undefined): string {
  return typeof stored === 'string' && stored.trim() ? stored : DEFAULT_DESIGN_GUIDE;
}

/** What Settings stores for `text`: null for the default or blank, so a later default reaches everyone who never edited it. */
export function storedDesignGuide(text: string): string | null {
  return text.trim() && text !== DEFAULT_DESIGN_GUIDE ? text : null;
}
