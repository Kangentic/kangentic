import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { callHandler, withProject, PROJECT_SELECTOR_DESCRIPTION } from './handler-helpers';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import type { AutomationConfigReader } from './browser-tools';
import type { RequestResolver } from './project-resolver';
import { originalFromPane } from '../../artifacts/local/pane-original';
import type { OriginalInput } from '../../artifacts/local/artifact-originals';

const TASK_ID_DESCRIPTION = 'Task id or #number. Omit to use the task this session belongs to.';

/** What the Original tool needs to read the caller's own Browser pane. */
export interface ArtifactPaneDependencies {
  /** The project this connection is bound to, whose panes alone the caller reads. */
  projectId: string;
  /** The caller's task id, or its Command Terminal's owner key (`callerBrowserOwner`). */
  browserOwner: string | undefined;
  getAutomationConfig: AutomationConfigReader;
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
): void {
  // --- kangentic_artifact_save ---
  server.registerTool(
    'kangentic_artifact_save',
    {
      description: 'Save an HTML page or a design canvas as one of the task\'s artifacts. It stays in the project, off the web, and shows in the task\'s Artifacts view, where the owner reviews it and sends you notes. One turn is one version (v1, v2, ...): your first save of an artifact in a turn makes the version, later saves in that turn replace it, so save as you go, and once the turn ends or the owner\'s notes reach you that version never changes. '
        + 'path is an .html file (saved as a page), one file of any other type (a picture, PDF, video, Markdown or other text, a Word, Excel or PowerPoint file, shown as it is), or a folder. A folder holds an index.html (a page) or a canvas.json (a canvas): {"boards": [{"file": "boards/pricing.html", "title": "Pricing", "width": 1280, "options": [{"label": "A1"}, {"label": "A2", "recommended": true}]}]}. '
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
    },
    async ({ path, name, artifactId, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_save', {
      path,
      name,
      artifactId,
      taskId,
    }, { ...ctx, callerTaskId, callerSessionId }, 'Failed to save the artifact')),
  );

  // --- kangentic_artifact_original ---
  server.registerTool(
    'kangentic_artifact_original',
    {
      description: 'Save the app as it is now as a new artifact\'s Original, the page a design starts from. With no path it saves the page open in your Browser pane, so open the app\'s page there first. For an app with no web page, pass path to a screenshot you took of it. '
        + 'A picture the owner pasted or attached is a reference for what they want. It is never the Original. '
        + 'Then copy the Original into the folder this answers with, change the copy, and save it with kangentic_artifact_save and this artifactId.',
      inputSchema: z.object({
        path: z.string().max(4000).optional().describe('Absolute path where you run, of a screenshot of the app (.png, .jpg, .webp or .gif). Omit to save the page in your Browser pane.'),
        name: z.string().max(200).optional().describe('A short title, not the page\'s heading: two to four words in sentence case that a person finds it by on the card, like "Pricing page". 40 characters at most. Omit to use the page\'s title when that is short enough.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ path, name, taskId, project }) => withProject(resolver, project, async (ctx) => {
      let capturedOriginal: OriginalInput | undefined;
      if (path === undefined || path.trim() === '') {
        const captured = await originalFromPane({
          projectId: pane.projectId,
          callerSessionId: callerSessionId ?? undefined,
          browserOwner: pane.browserOwner,
          config: pane.getAutomationConfig(),
        });
        if (!captured.ok) return { content: [{ type: 'text' as const, text: captured.error.detail }], isError: true };
        capturedOriginal = captured.data;
      }
      return callHandler('artifact_original', { path, name, taskId }, { ...ctx, callerTaskId, callerSessionId, capturedOriginal }, 'Failed to save the Original');
    }),
  );

  // --- kangentic_artifact_list ---
  server.registerTool(
    'kangentic_artifact_list',
    {
      description: 'List a task\'s local artifacts: each one\'s id, name, kind (page or canvas), its versions with their sizes and times, and its Original when the owner started it from a link or a file.',
      inputSchema: z.object({
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_list', {
      taskId,
    }, { ...ctx, callerTaskId }, 'Failed to list artifacts')),
  );

  // --- kangentic_artifact_read ---
  server.registerTool(
    'kangentic_artifact_read',
    {
      description: 'Find one version of a local artifact: the folder its files are in where you run, and for a canvas the boards its canvas.json lists. Read the files from there, copy them to change them, and save the result with kangentic_artifact_save. A note the owner sends names the version it was made on; read that one.',
      inputSchema: z.object({
        artifactId: z.string().max(40).describe('The artifact, from kangentic_artifact_list.'),
        version: z.union([z.number().int().min(1), z.literal('original')]).optional().describe('A version number, or "original" for what the owner brought. Omit for the newest version.'),
        taskId: z.string().max(80).optional().describe(TASK_ID_DESCRIPTION),
        project: z.string().optional().describe(PROJECT_SELECTOR_DESCRIPTION),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ artifactId, version, taskId, project }) => withProject(resolver, project, (ctx) => callHandler('artifact_read', {
      artifactId,
      version,
      taskId,
    }, { ...ctx, callerTaskId }, 'Failed to read the artifact')),
  );
}
