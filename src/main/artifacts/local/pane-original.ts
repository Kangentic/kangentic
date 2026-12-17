/**
 * The page open in an agent's Browser pane, as an artifact's Original (#1370 [60]):
 * the app's real page, saved as a still the agent copies and changes.
 *
 * It is read the way `kangentic_browser_query_dom` reads, at the observe tier, so
 * the page is never loaded again and the user keeps the pane. Its images are
 * fetched after the pane is let go.
 */

import { PAGE_ENTRY_FILE } from '../../../shared/artifacts/canvas-manifest';
import { MAX_ARTIFACT_FILE_BYTES, UNNAMED_ORIGINAL, cleanArtifactName } from '../../../shared/artifacts/local-artifacts';
import { withGuest, type DriverResult } from '../../browser/browser-pane-driver';
import type { ResolvedBrowserAutomationConfig } from '../../browser/browser-automation-config';
import { boundedEvaluate } from '../../browser/cdp/bounded-evaluate';
import { linkBoardManifest, type OriginalInput } from './artifact-originals';
import { SERIALIZE_PAGE_SCRIPT, inlineFiles, isSerializedPage, kitFromPage, serializeKitScript, type PageKit } from './page-serializer';

export interface PaneOriginalRequest {
  projectId: string;
  callerSessionId?: string;
  /** The caller's task id, or its Command Terminal's owner key. Undefined for a caller with neither. */
  browserOwner: string | undefined;
  config: ResolvedBrowserAutomationConfig;
}

/** The address Play opens, or undefined for a page that is not on the web (a blank pane, a file). */
function webAddress(url: string): URL | undefined {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  return parsed && /^https?:$/.test(parsed.protocol) ? parsed : undefined;
}

/**
 * Read the pane's page into a design kit (#1488): its stylesheet, its markup and each element
 * `selectors` picks, in the order given. A pane that cannot be read answers with the driver's own
 * error, for the agent.
 */
export async function kitFromPane(request: PaneOriginalRequest, selectors: readonly string[]): Promise<DriverResult<{ url: string; kit: PageKit }>> {
  const read = await withGuest(
    {
      selector: { projectId: request.projectId, callerSessionId: request.callerSessionId, callerTaskId: request.browserOwner },
      capability: 'observe',
      config: request.config,
    },
    async (webContents) => ({
      evaluated: await boundedEvaluate(webContents, serializeKitScript(selectors)),
      address: webAddress(webContents.getURL()),
      session: webContents.session,
    }),
  );
  if (!read.ok) return read;
  const { evaluated, address, session } = read.data;
  if (!address) {
    return { ok: false, error: { kind: 'page-not-saved', detail: 'The Browser pane shows no web page. Open the app\'s page in it first (kangentic_browser_open_pane), served from the current code.' } };
  }
  const page = evaluated.value;
  if (evaluated.error !== null || !isSerializedPage(page)) {
    return { ok: false, error: { kind: 'page-not-saved', detail: `The page in the Browser pane could not be read${evaluated.error ? `: ${evaluated.error}` : '.'}` } };
  }
  return { ok: true, data: { url: address.href, kit: await kitFromPage(session, page) } };
}

/** Read the pane's page. A pane that cannot be read answers with the driver's own error, for the agent. */
export async function originalFromPane(request: PaneOriginalRequest): Promise<DriverResult<OriginalInput>> {
  const read = await withGuest(
    {
      selector: { projectId: request.projectId, callerSessionId: request.callerSessionId, callerTaskId: request.browserOwner },
      capability: 'observe',
      config: request.config,
    },
    async (webContents) => ({
      evaluated: await boundedEvaluate(webContents, SERIALIZE_PAGE_SCRIPT),
      address: webAddress(webContents.getURL()),
      session: webContents.session,
    }),
  );
  if (!read.ok) return read;
  const { evaluated, address, session } = read.data;
  if (!address) {
    return { ok: false, error: { kind: 'page-not-saved', detail: 'The Browser pane shows no web page. Open the app\'s page in it first (kangentic_browser_open_pane), or pass path to a screenshot of the app.' } };
  }
  const page = evaluated.value;
  if (evaluated.error !== null || !isSerializedPage(page)) {
    return { ok: false, error: { kind: 'page-not-saved', detail: `The page in the Browser pane could not be read${evaluated.error ? `: ${evaluated.error}` : '.'}` } };
  }
  const bytes = Buffer.from(await inlineFiles(session, page), 'utf8');
  if (bytes.length > MAX_ARTIFACT_FILE_BYTES) {
    return { ok: false, error: { kind: 'page-not-saved', detail: 'That page is larger than 25 MB. Pass path to a screenshot of it instead.' } };
  }
  const name = cleanArtifactName(page.title) ?? cleanArtifactName(address.hostname) ?? UNNAMED_ORIGINAL;
  return {
    ok: true,
    data: { name, kind: 'web', url: address.href, captured: true, files: [{ path: PAGE_ENTRY_FILE, bytes }, linkBoardManifest(name, page.width)] },
  };
}
