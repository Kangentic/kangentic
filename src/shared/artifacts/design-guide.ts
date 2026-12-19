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
  'Draw each board at one of two fidelities, never between them. Ask of each board: would every option be drawn on the same screen with the same parts? If yes, the decision is about how the screen looks and works, so draw it real. If no, because the options differ in which screens, boards, steps or places exist, it is a decision about shape, so draw it as a wireframe, and give its board "fidelity": "wireframe" in canvas.json. When unsure, draw it real. Current and the options on one board share the board\'s fidelity.',
  '',
  'A real drawing starts from the real screen, never from source code. When the project names a serve command, Kangentic serves this task\'s worktree and your Browser pane is already open on it, so never start the app yourself. Capture the screen with kangentic_artifact_kit, naming the parts you need as fragments. It keeps the page\'s stylesheets and markup in that build\'s kit and adds each screen you capture to it. With no page open it copies the saved kit and says how old it is. It also copies the kit into your drawing folder: link kit/styles.css from each board, and read kit/styles.css and kit-markup/ by search, never whole. Build each option from that markup, and change only what the option changes. Never type a style by hand: no colors copied from source code, no stand-in glyphs for icons. Pass artifactId to kangentic_artifact_original to add another screen to a canvas you already have. A screen you cannot capture is drawn as a wireframe.',
  '',
  'A board that shows no screen, such as an architecture diagram, a flow or a data model, is drawn as a diagram: labeled boxes and arrows in the canvas framing, with no kit and no "fidelity" field.',
  '',
  'For a desktop, native, mobile or terminal app, Current is a screenshot of the screen, from the owner or the project\'s own tooling, added with kangentic_artifact_original and path, and each option is a wireframe beside it at the screenshot\'s proportions. A project with a web build it can serve, such as Storybook or a web target, goes through the kit instead.',
  '',
  'A wireframe is gray boxes and plain text at the screen\'s proportions, with real labels and no app colors, icons or fonts. Its sketch is the finished board.',
  '',
  'Text in a drawing is sample text that reads like the app\'s own. Never use names, emails or other data read off a captured page or the owner\'s other projects.',
  '',
  'Build the framing from kangentic-canvas.css, which Kangentic keeps in your drawing folder. Link it from every board. Its first comment names the classes for the row, headings, wells, the Recommended badge and the wireframe look. Write no framing styles of your own. Keep every board file at the top of the drawing folder, beside kit/ and kangentic-canvas.css, so the links and the kit\'s paths resolve.',
  '',
  'Save early, then build the canvas up in passes, so the owner watches it come together. The first save is a sketch, and it comes first: take one look at the screen it changes, then save every board with its column headings, its wells, and each option as plain boxes with real labels. The long reading comes after it, and an option may change once you have read more. The passes that follow are for real boards only, since a wireframe board ends at its sketch. Then save after each pass that changes what the owner sees: Current from the real screen, then one option at a time in the app\'s own look, then the details. Saves in one turn replace that turn\'s version, so passes add no versions. Build each pass on the files the last one saved, and change only what it adds. Never write a board again from scratch. Work out what decides an option, such as a width or a cost, after the first save, and put the numbers in its well on a later pass. The canvas the turn ends on is the one the owner reviews.',
  '',
  'Check every version before the turn ends, v1 and every revision alike, with kangentic_artifact_picture. To check a drawing you have not saved, pass its path. Picture each option\'s changed area at full size, beside Current and beside the option\'s other states. Say in one line what differs from Current that the owner can see; when you cannot, the drawing is not finished. On a revision, confirm the change the owner asked for shows on every board it touches. Fix what you find and save again before you end the turn. Never build your own capture tooling.',
  '',
  'Every option keeps the project\'s own rules. Before you draw the options in full, read the rules and design docs that cover the screen, and look at how other screens of the app already solve the same thing. Read what the drawing needs and no more, with all of one step\'s searches and reads in one go. Reuse a pattern the app has before you invent one, and drop an option a rule forbids. In the line under an option\'s code, name the rule or screen it follows when that is why it is there.',
  '',
  'A copy is not a new design. When you build v1 from an Original, the Original decides the layout: its boards, order, sizes, titles, text and codes. The rules below on rows, columns, option counts, codes, wells, badges and titles are for what you draw new, so add none of them to a copy and move nothing to fit them. Saving early and in passes still applies. Compare once, on the last pass: one picture of each Original board beside one of yours, then fix what differs and stop. A change the owner\'s note asks for follows the whole guide.',
  '',
  'Show a change where it lives. Draw the whole screen or panel it sits in, cropped to that surface, with the change made in place. Put no outline, arrow or callout over it: the owner compares versions with the Timeline.',
  '',
  'A change too small to see at fit size needs one close-up row at the top of the board: the changed part cut from each drawing at 2x, side by side in column order, one line per state that matters. Build it with the kng-closeups classes of kangentic-canvas.css.',
  '',
  'When a decision is about motion or a change between states, such as a transition, something that follows a scroll, or a control that moves, a still cannot show it. Draw that board as a live prototype the owner plays with Play. Draw stills for everything else.',
  '',
  'A prototype is one view at real size, built from the kit like any real board. Its switches are a toggle group above the view, one button per option labeled with its code: every option looks like a button whether or not it is picked, the others as raised keys on a light gray track and the picked one filled with the text color, each with aria-pressed. It loops through the states that decide the option on its own, and stops while the owner drives it by hand. Use the app\'s own timing and easing. Its first frame shows the deciding state with the recommended option picked, so a picture of the board still reads. Settling it keeps Current and the pick in the toggle group. Check a prototype with kangentic_artifact_picture and its steps, which click, scroll, wait and picture in a hidden page. Never check it in a Browser pane or with a server of your own.',
  '',
  'One board per decision, so the owner compares its options without scrolling. Several decisions are several boards, stacked top to bottom in the order they are decided.',
  '',
  'Every choice has a code of its own, so the owner can answer "A2". A board\'s letter is its order in canvas.json when it is first drawn: the first is A, the next B. An option\'s code is its board\'s letter and its place: A1, A2, A3 on the first board, B1, B2 on the second. A canvas that came with codes of its own, such as 2A or 6B, keeps them: the owner already uses them. Give a new option the next code in that canvas\'s own pattern, and never change an existing one.',
  '',
  'Lay a decision out in one row. Draw what is there today once, on the left, then each option to its right, all at real size and aligned at the top. Head the columns "Current", then each option\'s code ("A1", "A2"), in a heading size, with a rule after Current. Current is the baseline, not a choice: set its heading in the muted text color and the option codes in full color, and draw Current at the board\'s fidelity, at full strength, so a real board matches the real screen. When that row would be wider than 3840px, as whole pages or panels are, stack the same columns down the board instead, in the same order. Leave the same 24px margin on all four sides of every board. Start the row at that margin and each drawing at its column\'s left edge, never centered: the view puts every board at one left edge, so options line up from board to board.',
  '',
  'Draw as many options as the decision really has. When the answer is clear, that is one option, the change you recommend. Draw two or three when there are real alternatives, and up to five when you find more. Draw more than five only when the owner asks for more. Never pad a board to reach a number, and never draw one per small variation. Give the board one entry in its options for each, in column order, labeled with its code, and mark the one you recommend with "recommended": true. Put a filled "Recommended" badge in the accent color beside the recommended column\'s code.',
  '',
  'Under every heading, Current included, put a lightly tinted well that says what the drawing cannot: under Current, what is wrong today; under each option, what it costs, what it trades away, or how it behaves in a state the board does not draw; under the recommended one, why it beats the others or, when it is the only one, why it is the right change. Never describe what the drawing already shows. Keep each to one or two short sentences, and give the wells one height, so every drawing starts on the same line below them.',
  '',
  'The view shows each board\'s title above it, so do not draw the board\'s title again inside it. Give each board a title that names its decision in a few words ("Agent status on the card").',
  '',
  'A blank canvas with a short request: draw the decision as one board, the current state and the options the decision really has, with one recommended. Ask first only when two readings of the request lead to very different drawings, and then ask in one line.',
  '',
  'Once the owner picks an option, the next version settles that board: it keeps Current beside the pick, drops the other options, marks the pick with "picked": true in canvas.json, and moves the board to the end of the canvas, so the decisions still open stay at the top. A settled board keeps its letter and codes. Carry the pick into every board it touches. A pick on a wireframe board is drawn real in the next version, with every board that follows from it, without being asked.',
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
