/**
 * The preload of every Browser guest frame: a pane's `<webview>`, its pop-out,
 * an offscreen lane and an OAuth popup. Registered on the guest's Session by
 * `installEmbeddedBrowserSessionPolicy` (`src/main/browser/guest-session-policy.ts`),
 * never set by the renderer, which `will-attach-webview` still forbids.
 *
 * It renders a user's page, not Kangentic, so it exposes NOTHING to the page: no
 * `exposeInMainWorld`, no `ipcRenderer`. Its one job runs in the page's main world
 * before any page script (`executeInMainWorld` is synchronous): silencing a passkey
 * autofill request (`passkey-conditional-shim.ts`, decision 51).
 * `tests/unit/guest-preload-wiring.test.ts` holds both.
 */
import { contextBridge } from 'electron';
import { suppressConditionalMediation } from './passkey-conditional-shim';

contextBridge.executeInMainWorld({ func: suppressConditionalMediation });
