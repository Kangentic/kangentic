/**
 * Which requests may be run on the host twice, so one whose answer a drop lost can be asked again
 * (`RemoteLink.repairRequests`). A read is, and so is a change that leaves the same thing however often it
 * runs. One whose second run would do something else (a second agent, a file taken twice, a command run
 * again) is not, and neither is one not named here, so a new method is never repeated by accident.
 *
 * The second answer may differ from the first: a patch run again reports no change. So a request whose caller
 * acts on such an answer is not here either. A `retireIfIdle` that reached the program after the one that
 * retired would be told that nothing did.
 *
 * Imports only types. It runs in the pty host process.
 */

import type { RemoteMethod, RemoteRequestParams } from '../protocol/messages';

const REPEAT_SAFE_METHODS: ReadonlySet<RemoteMethod> = new Set<RemoteMethod>([
  // Reads of the host.
  'hostInfo',
  'snapshot',
  'readFile',
  'pathPresence',
  'listeningPorts',
  'programInfo',
  // Reads of one session.
  'getScrollback',
  'getScrollbackForRenderer',
  'getSerializedFrame',
  'getSeedFrame',
  'getRawScrollback',
  'getOutputPeek',
  'getPromptDraft',
  'drainWrites',
  // Changes that end the same way twice: a binding, a watch, a file's whole text, a setting in a JSON file,
  // and folders that are already gone.
  'rebind',
  'watchHooks',
  'unwatchHooks',
  'watchFiles',
  'unwatchFiles',
  'writeFileRaw',
  'jsonPatch',
  'removeEmptyDirectories',
  'pruneVersions',
]);

export function isRepeatSafeRequest(method: RemoteMethod, params: unknown): boolean {
  if (REPEAT_SAFE_METHODS.has(method)) return true;
  // A write that checks what it replaces reads its own first run as a conflict.
  if (method === 'writeFiles') return (params as RemoteRequestParams<'writeFiles'>).files.every((file) => file.expect === undefined);
  return false;
}
