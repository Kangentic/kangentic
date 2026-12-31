import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { appendNoticeLine, callHandler, withProject, PROJECT_SELECTOR_DESCRIPTION } from './handler-helpers';
import { ALWAYS_LOADED_META, READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import type { AutomationConfigReader } from './browser-tools';
import type { RequestResolver } from './project-resolver';
import { kitFromPane, originalFromPane } from '../../artifacts/local/pane-original';
import { FRAGMENT_NAME } from '../../artifacts/local/design-kit';
import { MAX_KIT_FRAGMENTS } from '../../artifacts/local/page-serializer';
import { MAX_STEPS, MAX_STEP_PICTURES, MAX_STEP_WAIT_MS, MAX_TOTAL_WAIT_MS } from '../../artifacts/local/motion-steps';
import type { OriginalInput } from '../../artifacts/local/artifact-originals';
import { writeBrowserCaptureFile, type CaptureDelivery } from './browser-capture-file';
import {
  NOTES_FOR_EVALUATION_PARAMETER, artifactToolTexts, designGuideDescription, notesDescription, type DesignRole,
} from '../../artifacts/design-roles';

const TASK_ID_DESCRIPTION = 'Task id or #number. Omit to use the task this session belongs to.';

/** What the Original tool needs to read the caller's own browser. */
export interface ArtifactPaneDependencies {
  /** The project this connection is bound to, whose panes alone the caller reads. */
  projectId: string;
  /** The caller's task id, its Command Terminal's owner key, or its Design agent key (`callerBrowserOwner`). */
  browserOwner: string | undefined;
  getAutomationConfig: AutomationConfigReader;
  /** The caller's capture folder inside its working directory, where a picture is written. */
  captureDirectory?: () => string;
  /** Copies a written picture to the host for a remote project; names it as it is for a local one. */
  deliverCapture?: CaptureDelivery;
}

/**
 * Register the local artifact tools (#1370). Every agent gets them, so a page
 * or a design canvas any agent draws lands in the task's Artifacts view without
 * a publish. They save to the project and never put anything on the web.
 */
export function registerArtifactTools(
  server: McpServer,
  resolver: RequestResolver,
  // The task whose agent is calling, resolved from the request's caller segment; null for a caller with no task.
  callerTaskId: string | null,
  // The calling session, from the request's caller segment: a save in the turn that already saved an artifact replaces that turn's version.
  callerSessionId: string | null,
  pane: ArtifactPaneDependencies,
  // Who draws a design for this caller (#1449, #1501). A task's own agent, where the task has a
  // Design agent, reads save, Original, list and read as tools for filing its own work, and is
  // sent to the Design agent for a design. A session outside the task is sent to the task's own
  // agent instead. A Design agent, and any agent where none is set, reads them as the tools it
  // draws with. No tool is refused to any of them.
  designRole: DesignRole = 'unset',
): void {
  // Null for a caller that draws its own designs.
  const routing = artifactToolTexts(designRole);
  // A Design agent saves, reads and pictures in nearly every turn, so it never waits to find these.
  const drawingMeta = designRole === 'drawer' ? { _meta: ALWAYS_LOADED_META } : {};

  // --- kangentic_artifact_save ---
  server.registerTool(
    'kangentic_artifact_save',
    {
      description: routing ? routing.saveDescription : 'Save an HTML page or a design canvas as one of the task\'s artifacts. It stays in the project, off the web, and shows in the task\'s Artifacts view, where the owner reviews it and sends you notes. One turn is one version (v1, v2, ...): your first save of an artifact in a turn makes the version, later saves in that turn replace it, so save as you go, and once the turn ends or the owner\'s notes reach you that version never changes. '
        + 'path is an .html file (saved as a page), one file of any other type (a picture, PDF, video, Markdown or other text, a Word, Excel or PowerPoint file, shown as it is), or a folder. A folder holds an index.html (a page) or a canvas.json (a canvas): {"boards": [{"file": "pricing.html", "title": "Pricing", "width": 1280, "options": [{"label": "A1"}, {"label": "A2", "recommended": true}]}, {"file": "layout.html", "title": "One board or several", "width": 1280, "fidelity": "wireframe"}]}. A board drawn as a wireframe says "fidelity": "wireframe"; any other board is drawn real. '
        + 'Boards are stacked top to bottom and the view measures their heights; each board is its own HTML file drawn at its width. Pages and boards are refused every fetch and connection to another origin and open no windows, so inline styles, scripts and images, or keep them in the folder. '
        + 'Omit artifactId for a new artifact (name it); pass it to save the next version. This tool publishes nothing. Put a page on the web only when the owner asks for that.',
      inputSchema: z.object({
        path: z.string().max(4000).describe('Absolute path where you run: an .html file, one file of any other type, or a folder holding a canvas.json or an index.html.'),
        name: z.string().max(200).optional().describe('A short title, not the page\'s heading: two to four words in sentence case that a person finds it by on the card, like "Card links review". 40 characters at most. Required for a new artifact; renames an existing one.'),
        artifactId: z.string().max(40).optional().describe('The artifact to save a new version of, from this tool\'s last answer or kangentic_artifact_list. Omit to make a new artifact.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
      ...drawingMeta,
    },
    async ({ path, name, artifactId, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_save', {
      path,
      name,
      artifactId,
      taskId,
    }, { ...ctx, designRole, callerTaskId, callerSessionId }, 'Failed to save the artifact')),
  );

  // --- kangentic_artifact_original ---
  server.registerTool(
    'kangentic_artifact_original',
    {
      description: (routing ? `${routing.originalLead} ` : '') + 'Save the app as it is now as a new artifact\'s Original, the page a design starts from. With no path it saves the page open in your browser, so open the app\'s page there first (kangentic_browser_open_pane). For an app with no web page, pass path to a screenshot you took of it. '
        + 'A picture the owner pasted or attached is a reference for what they want. It is never the Original. '
        + 'Then copy the Original into the folder this answers with, change the copy, and save it with kangentic_artifact_save and this artifactId. '
        + 'For another screen of a canvas you already have, pass that artifactId: the page in your browser is written into the drawing folder as one more board file, no artifact is made, and the answer gives the canvas.json entry to add.',
      inputSchema: z.object({
        path: z.string().max(4000).optional().describe('Absolute path where you run, of a screenshot of the app (.png, .jpg, .webp or .gif). Omit to save the page in your browser.'),
        name: z.string().max(200).optional().describe('A short title, not the page\'s heading: two to four words in sentence case that a person finds it by on the card, like "Pricing page". 40 characters at most. Omit to use the page\'s title when that is short enough. With artifactId it is the board\'s title, and its file is named after it.'),
        artifactId: z.string().max(80).optional().describe('An artifact of this task you are drawing. The page in your browser is added to its drawing folder as another board and no new artifact is made. Takes no path.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ path, name, artifactId, taskId, project }) => withProject(resolver, project, async (projectContext) => {
      let capturedOriginal: OriginalInput | undefined;
      let captureNote: string | undefined;
      if (path === undefined || path.trim() === '') {
        const captured = await originalFromPane({
          projectId: pane.projectId,
          callerSessionId: callerSessionId ?? undefined,
          browserOwner: pane.browserOwner,
          config: pane.getAutomationConfig(),
        });
        if (!captured.ok) return { content: [{ type: 'text' as const, text: captured.error.detail }], isError: true };
        ({ captureNote, ...capturedOriginal } = captured.data);
      }
      const result = await callHandler('artifact_original', { path, name, artifactId, taskId }, { ...projectContext, designRole, callerTaskId, callerSessionId, capturedOriginal }, 'Failed to save the Original');
      return captureNote ? appendNoticeLine(result, captureNote) : result;
    }),
  );

  // --- kangentic_artifact_kit ---
  server.registerTool(
    'kangentic_artifact_kit',
    {
      description: (routing ? `${routing.kitLead} ` : '') + 'Capture the page open in your browser into the project\'s design kit, the app\'s own stylesheet and markup that a real drawing is built from. The page must be served from the current code, never an old build. Open the app\'s page first (kangentic_browser_open_pane), unless Kangentic told you it serves this task\'s worktree: this tool then opens that page for you. '
        + 'The kit is kept per build of the app, so a later canvas starts from it: each capture adds the page, its stylesheets and the fragments you name to that build\'s kit, and never touches another build\'s. '
        + 'With no page to capture it copies the project\'s saved kit as it is and says how old it is and whether it is from this task\'s branch. '
        + 'It is copied into your drawing folder: kit/styles.css and kit/assets/ for boards to link, and kit-markup/ with the page and each fragment, one tag per line. The answer lists the files and their sizes, never their contents: read them by search, never whole.',
      inputSchema: z.object({
        fragments: z.record(z.string(), z.string().min(1).max(400)).optional()
          .describe(`Parts of the page to keep as files, by name: {"task-card": "[data-testid=task-card]", "column-header": ".column header"}. Each takes the first element its CSS selector matches. Names are lowercase words joined by dashes. At most ${MAX_KIT_FRAGMENTS}.`),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
      ...drawingMeta,
    },
    async ({ fragments, taskId, project }) => withProject(resolver, project, async (projectContext) => {
      const picks = Object.entries(fragments ?? {}).map(([name, selector]) => ({ name, selector }));
      if (picks.length > MAX_KIT_FRAGMENTS) {
        return { content: [{ type: 'text' as const, text: `Name at most ${MAX_KIT_FRAGMENTS} fragments in one capture. Capture again for more.` }], isError: true };
      }
      const badName = picks.find((pick) => !FRAGMENT_NAME.test(pick.name));
      if (badName) {
        return { content: [{ type: 'text' as const, text: `"${badName.name}" is not a fragment name. Use lowercase letters, digits and dashes, like "task-card", and not a Windows device name such as "con" or "nul".` }], isError: true };
      }
      const read = await kitFromPane({
        projectId: pane.projectId,
        callerSessionId: callerSessionId ?? undefined,
        browserOwner: pane.browserOwner,
        config: pane.getAutomationConfig(),
      }, picks.map((pick) => pick.selector));
      const captureNote = read.ok ? read.data.captureNote : undefined;
      const capturedKit = read.ok
        ? { ok: true as const, url: read.data.url, kit: read.data.kit }
        : { ok: false as const, detail: read.error.detail };
      const result = await callHandler('artifact_kit', { picks, taskId }, { ...projectContext, designRole, callerTaskId, callerSessionId, capturedKit }, 'Failed to capture the design kit');
      return captureNote ? appendNoticeLine(result, captureNote) : result;
    }),
  );

  // --- kangentic_artifact_list ---
  server.registerTool(
    'kangentic_artifact_list',
    {
      description: 'List a task\'s local artifacts: each one\'s id, name, kind (page or canvas), its versions with their sizes and times, and its Original when the owner started it from a link or a file.' + (routing ? ` ${routing.listTail}` : ''),
      inputSchema: z.object({
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_list', {
      taskId,
    }, { ...ctx, designRole, callerTaskId }, 'Failed to list artifacts')),
  );

  // --- kangentic_artifact_read ---
  server.registerTool(
    'kangentic_artifact_read',
    {
      description: routing ? routing.readDescription : 'Find one version of a local artifact: the folder its files are in where you run, and for a canvas the boards its canvas.json lists. Read the files from there, copy them to change them, and save the result with kangentic_artifact_save. A note the owner sends names the version it was made on; read that one.',
      inputSchema: z.object({
        artifactId: z.string().max(40).describe('The artifact, from kangentic_artifact_list.'),
        version: z.union([z.number().int().min(1), z.literal('original')]).optional().describe('A version number, or "original" for what the owner brought. Omit for the newest version.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
      ...drawingMeta,
    },
    async ({ artifactId, version, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_read', {
      artifactId,
      version,
      taskId,
    }, { ...ctx, designRole, callerTaskId }, 'Failed to read the artifact')),
  );
  // --- kangentic_artifact_picture ---
  const { captureDirectory, deliverCapture } = pane;
  server.registerTool(
    'kangentic_artifact_picture',
    {
      description: 'Save a picture of one board as a PNG file you can read or attach, the way the owner\'s Copy image grabs one. It is drawn at the board\'s own width. '
        + (routing ? '' : 'The answer shows you the picture too, so you need not open the file. ')
        + 'Pass artifactId for a saved version or the Original, or path for a file or folder you have not saved yet, so you can check how it draws before you save it. '
        + 'Pass file to picture one HTML file as a board of its own, whether or not canvas.json lists it. '
        + 'Pass selector to cut it to the element a CSS selector finds on the board, or crop for a box in the board\'s own pixels; omit both for the whole board. It writes a file in a Kangentic captures folder inside your working directory, saves no artifact and never touches the clipboard. '
        + 'The reply names any frame on the board that did not load. '
        + 'Pass steps to check a live prototype\'s motion: it clicks, scrolls, waits and takes a picture at each picture step, in a hidden page with the board\'s loops playing, and saves one file per picture. '
        + 'Use it to check your own drawing, and for a PR, an issue or a review that needs a picture of the design.',
      inputSchema: z.object({
        artifactId: z.string().max(40).optional().describe('A saved artifact, from kangentic_artifact_list. Pass this or path, not both.'),
        path: z.string().max(4096).optional().describe('An absolute path where you work to what is not saved yet: an .html file, or a folder holding a canvas.json or an index.html, the shapes kangentic_artifact_save takes. Nothing is saved.'),
        version: z.union([z.number().int().min(1), z.literal('original')]).optional().describe('With artifactId: a version number, or "original". Omit for the newest version.'),
        board: z.number().int().min(0).optional().describe('Which board of a canvas, counted from 0 in its canvas.json order. Omit for the first. A page has one board.'),
        file: z.string().max(240).optional().describe('An .html file by its path inside the version or folder, like "frames/header.html", pictured as a board of its own. Pass this or board, not both.'),
        width: z.number().int().optional().describe('With file: the width to draw it at, in pixels. Omit for the width canvas.json gives the file, or 1280 when it lists none.'),
        selector: z.string().max(500).optional().describe('A CSS selector on the board, like "#pricing .plan-card". The picture is cut to the first element it finds.'),
        crop: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional().describe('A box in the board\'s own pixels, its top left at 0, 0.'),
        // Each step is checked by motionStepsOf, so a wrong one is refused by its number, not by the schema.
        steps: z.array(z.unknown()).optional().describe(
          `Up to ${MAX_STEPS} steps run in order on the board: { "click": "<selector>" }, { "wheel": { "deltaY": 400, "selector"?: "<selector>", "deltaX"?: 0, "shiftKey"?: false } }, { "wait": ms } (up to ${MAX_STEP_WAIT_MS} each, ${MAX_TOTAL_WAIT_MS} in all) and { "picture": "<label>" } (up to ${MAX_STEP_PICTURES}). selector or crop cuts every picture. The answer shows every picture side by side.`,
        ),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
      ...drawingMeta,
    },
    async ({ artifactId, path: sourcePath, version, board, file, width, selector, crop, steps, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_picture', {
      artifactId,
      path: sourcePath,
      version,
      board,
      file,
      width,
      selector,
      crop,
      steps,
      taskId,
    }, {
      ...ctx,
      designRole,
      callerTaskId,
      // The prefix keeps pictures under the captures folder's own rolling prune.
      savePicture: captureDirectory && deliverCapture
        ? async (png: Buffer) => deliverCapture(await writeBrowserCaptureFile(captureDirectory(), 'artifact', 'png', png))
        : undefined,
    }, 'Failed to save the picture')),
  );

  // --- kangentic_artifact_rename ---
  server.registerTool(
    'kangentic_artifact_rename',
    {
      description: 'Rename an artifact: the short title its card shows. Its versions do not change.',
      inputSchema: z.object({
        artifactId: z.string().max(40).describe('The artifact, from kangentic_artifact_list.'),
        name: z.string().max(200).describe('Two to four words in sentence case that a person finds it by on the card, like "Card links review". 40 characters at most.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ artifactId, name, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_rename', {
      artifactId,
      name,
      taskId,
    }, { ...ctx, designRole, callerTaskId }, 'Failed to rename the artifact')),
  );

  // --- kangentic_artifact_delete ---
  server.registerTool(
    'kangentic_artifact_delete',
    {
      description: 'Delete a whole artifact, one of its versions, or every version before one. It cannot be undone, so delete only what the owner asked you to. '
        + 'Pass version for one version, olderThan to delete every version before that one, or neither to delete the whole artifact with its Original.',
      inputSchema: z.object({
        artifactId: z.string().max(40).describe('The artifact, from kangentic_artifact_list.'),
        version: z.number().int().min(1).optional().describe('The one version to delete.'),
        olderThan: z.number().int().min(1).optional().describe('A version the artifact holds: every version before it is deleted, and it stays.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ artifactId, version, olderThan, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_delete', {
      artifactId,
      version,
      olderThan,
      taskId,
    }, { ...ctx, designRole, callerTaskId }, 'Failed to delete')),
  );

  // --- kangentic_artifact_open ---
  server.registerTool(
    'kangentic_artifact_open',
    {
      description: 'Show an artifact, at a version when you name one, in the task\'s Artifacts view, for when the owner asks to see it. The task\'s window switches to it now if the owner has the task open, else when they next open it. It never opens a window or brings Kangentic forward. It is refused for a task in To Do or Done, where the owner opens the view.',
      inputSchema: z.object({
        artifactId: z.string().max(40).describe('The artifact, from kangentic_artifact_list.'),
        version: z.union([z.number().int().min(1), z.literal('original')]).optional().describe('A version number, or "original". Omit for the newest version.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ artifactId, version, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_open', {
      artifactId,
      version,
      taskId,
    }, { ...ctx, designRole, callerTaskId }, 'Failed to show the artifact')),
  );

  // --- kangentic_artifact_notes ---
  server.registerTool(
    'kangentic_artifact_notes',
    {
      description: notesDescription(designRole),
      inputSchema: z.object({
        artifactId: z.string().max(40).describe('The artifact, from kangentic_artifact_list.'),
        version: z.number().int().min(1).optional().describe('The version the owner spoke about. Omit for the newest version.'),
        notes: z.string().max(4000).describe('The owner\'s words, as they wrote them: the option they picked, or their notes on the version.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        forEvaluation: z.boolean().optional().describe(NOTES_FOR_EVALUATION_PARAMETER),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ artifactId, version, notes, taskId, forEvaluation, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_notes', {
      artifactId,
      version,
      notes,
      taskId,
      forEvaluation,
    }, { ...ctx, designRole, callerTaskId, callerSessionId }, 'Failed to relay the notes')),
  );

  // --- kangentic_design_guide ---
  server.registerTool(
    'kangentic_design_guide',
    {
      description: designGuideDescription(designRole, callerTaskId !== null),
      inputSchema: z.object({
        action: z.enum(['read', 'add', 'replace', 'drop']).describe('What to do with the guide.'),
        rule: z.string().max(8000).optional().describe('For add and replace, the whole rule as one paragraph, rewritten so an agent that never saw the owner\'s words can follow it on any design. Never the note copied. 1,200 characters at most.'),
        target: z.string().max(2000).optional().describe('For replace and drop, the opening words of the rule to change, enough to match only that one.'),
        summary: z.string().max(400).optional().describe('For every change, what it says in one line of 60 characters at most, like "Recommended option first". The owner reads it in a notification.'),
        noteId: z.string().max(40).optional().describe('The id of the owner\'s note the change comes from, as the message that brought the notes gives it. A Command Terminal passes none.'),
        guideVersion: z.string().max(40).optional().describe('For every change, the version of the guide you compared it with: the "Guide version" in your copy, or the one the last answer gave. A change made from an older copy is refused, and the refusal holds the current guide.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
      ...drawingMeta,
    },
    async ({ action, rule, target, summary, noteId, guideVersion }) => withProject(resolver, undefined, (ctx) => callHandler('design_guide', {
      action,
      rule,
      target,
      summary,
      noteId,
      guideVersion,
    }, { ...ctx, designRole, callerTaskId, callerSessionId }, 'Failed to change the design guide')),
  );
}
