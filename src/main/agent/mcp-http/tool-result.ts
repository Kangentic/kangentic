import type { DriverError, DriverResult } from '../../browser/browser-pane-driver';
import type { ScreenshotResponse } from '../../browser/cdp/screenshot';
import type { CaptureCopy } from './browser-capture-file';

/**
 * MCP tool-result helpers for the in-process `kangentic_browser_*` family.
 * Maps the driver's `{ ok, data } | { ok: false, error }` envelope to the MCP
 * content-block shape, including proper image / resource_link blocks for
 * screenshots so they don't burn the agent's text token budget.
 */

type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string };

export interface McpToolResult {
  content: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: true;
  [extraKey: string]: unknown;
}

/** MCP `structuredContent` must be an object; wrap arrays, drop primitives. */
function toStructuredContent(data: unknown): Record<string, unknown> | null {
  if (data === null || data === undefined) return null;
  if (Array.isArray(data)) return { items: data };
  if (typeof data !== 'object') return null;
  return data as Record<string, unknown>;
}

/**
 * An error envelope. Extra fields on the error (an `ambiguous-selector`
 * refusal's `total` and `candidates`) ride in both blocks, so an agent reading
 * either one can pick a candidate without another call.
 */
export function errorToolResult(error: DriverError): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(error, null, 2) }],
    structuredContent: { error },
    isError: true,
  };
}

/** A result's `note`, for a tool that answers with data of its own instead of the driver's result. */
export function noteOf(result: DriverResult<unknown>): { note?: string } {
  return result.ok && result.note ? { note: result.note } : {};
}

/**
 * The driver's `note` in both blocks, so an agent reading either one sees it. Under
 * a name of its own, because several tools answer with a `note` about their data.
 */
function withDriverNote(toolResult: McpToolResult, note: string | undefined): McpToolResult {
  if (!note) return toolResult;
  return {
    ...toolResult,
    content: [...toolResult.content, { type: 'text', text: note }],
    ...(toolResult.structuredContent
      ? { structuredContent: { ...toolResult.structuredContent, pageControlNote: note } }
      : {}),
  };
}

/** Generic success/error mapper for non-screenshot tools. */
export function driverToolResult(result: DriverResult<unknown>): McpToolResult {
  if (!result.ok) return errorToolResult(result.error);
  const text =
    typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2);
  const structured = toStructuredContent(result.data);
  return withDriverNote(
    structured
      ? { content: [{ type: 'text', text }], structuredContent: structured }
      : { content: [{ type: 'text', text }] },
    result.note,
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

/**
 * Screenshot result: a real MCP image block (inline) or a resource_link
 * (persisted file) plus a metadata text block.
 *
 * An inline image with a copy on disk (`copyScreenshotForCaller`) names the copy as
 * `filePath`, with its `location`, so an agent that copies or publishes the
 * image copies a file inside its working directory, not the one Claude Code
 * spills it to.
 */
export function screenshotToolResult(
  result: DriverResult<ScreenshotResponse>,
  inlineCopy: CaptureCopy | null = null,
): McpToolResult {
  if (!result.ok) return errorToolResult(result.error);
  const data = result.data;
  const mimeType = data.format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const meta: Record<string, unknown> = {
    mode: data.mode,
    format: data.format,
    byteLength: data.byteLength,
    width: data.width,
    height: data.height,
    viewportWidth: data.viewportWidth,
    viewportHeight: data.viewportHeight,
    // Whether the three fields above were READ or substituted. When
    // `Page.getLayoutMetrics` fails, `screenshot.ts` fills in
    // `viewportWidth: 0`, which an agent could previously shrug at. Once a
    // viewport can be set deliberately it cannot: a zero is indistinguishable
    // from a genuine reading, and mapping image coordinates through a made-up
    // scale factor produces confidently wrong element positions.
    metricsAvailable: data.metricsAvailable,
    deviceScaleFactor: data.deviceScaleFactor,
    // The one to map image coordinates with. `deviceScaleFactor` is the page's
    // own ratio, and a capture scaled to fit its pane or a byte budget holds
    // fewer pixels than that.
    pixelsPerCssPixel: data.pixelsPerCssPixel,
    scale: data.scale,
    fullPage: data.fullPage,
    elementClip: data.elementClip,
    retries: data.retries,
  };
  if (data.note) meta.note = data.note;
  if (data.mode === 'file') {
    meta.filePath = data.filePath;
    meta.fileUri = data.fileUri;
    meta.reason = data.reason;
    meta.location = data.location ?? 'local';
    if (data.localFilePath) meta.localFilePath = data.localFilePath;
    const summary = `Screenshot persisted to ${data.filePath} (${formatBytes(data.byteLength)}, ${data.width}x${data.height}, ${data.format}). Use Read to view.`;
    const filename = data.filePath.split(/[\\/]/).pop() || 'screenshot';
    return withDriverNote({
      content: [
        { type: 'resource_link', uri: data.fileUri, mimeType, name: filename, description: summary },
        { type: 'text', text: JSON.stringify(meta, null, 2) },
      ],
      structuredContent: meta,
    }, result.note);
  }
  if (inlineCopy) {
    meta.filePath = inlineCopy.filePath;
    meta.location = inlineCopy.location;
  }
  return withDriverNote({
    content: [
      { type: 'image', data: data.base64, mimeType },
      { type: 'text', text: JSON.stringify(meta, null, 2) },
    ],
    structuredContent: meta,
  }, result.note);
}
