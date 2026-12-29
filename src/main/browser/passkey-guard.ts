import type { WebContents } from 'electron';
import {
  attachDebugger,
  detachDebugger,
  ensureVirtualAuthenticator,
  isDebuggerAttached,
  removeVirtualAuthenticator,
} from './cdp/cdp';
import { afterAgentInputBurst, isAgentDriving } from './agent-input-signal';
import { guestDriveDepth } from './guest-drive-queue';
import { forgetThrottleOwner } from './throttle-store';
import { getViewportOverride } from './viewport-override-store';
import { isDesignAgentBrowserOwner } from '../../shared/browser/browser-owner';
import type { BrowserGuestOwner } from '../../shared/browser/browser-guest-owner';
import { createChokepointReporter } from '../analytics/handled-report';

/**
 * Who controls a Browser surface, the agent or the person, and what follows from
 * it. Passkey requests on an agent's surface go to a virtual authenticator, and a
 * page nobody but the person uses has no debugger attached.
 *
 * ## Passkeys (decision 47)
 *
 * A sign-in page's load-time AUTOFILL request (`mediation: 'conditional'`) no
 * longer reaches the browser on any surface: the guest preload holds it
 * (`src/preload/passkey-conditional-shim.ts`, decision 51). What this guard
 * still covers is an EXPLICIT request on an agent's surface, which would open
 * Windows' "Choose a passkey" dialog with nobody there to answer it. While an
 * agent controls a surface, its passkey requests go to a
 * virtual authenticator instead (`ensureVirtualAuthenticator` in `cdp/cdp.ts`).
 * The person's own passkey sign-ins must keep reaching Windows Hello and the
 * phone, so the authenticator comes off the moment the person takes the surface
 * back.
 *
 * WHEN it goes on is the whole design, because the request that opens the
 * dialog runs on the page's FIRST load, and a request already handed to the OS
 * does not move to an authenticator added later:
 *
 * - An offscreen lane is armed before its first `loadURL` (`openLane`). A person
 *   never drives a lane.
 * - Every `withGuest` call at a tier that takes the pane (interact, navigate,
 *   eval) marks its owner and arms the guest before the tool body runs, so a
 *   `navigate` never loads unarmed. An observe call (a screenshot, a `wait`)
 *   arms nothing: it leaves the pane to the person, who may be signing in with
 *   their own passkey while the agent watches (task #1290).
 * - A guest created for an owner that is marked is armed at construction
 *   (`web-contents-created` in `src/main/index.ts`), before `did-attach` loads
 *   its `src`. That covers a pane `open_pane` mounts, a pop-out or dock that
 *   re-creates the guest, and a pane that reclaims a lane.
 *
 * ## The mark (decision 58)
 *
 * The mark is keyed by the surface's OWNER: a project and a task id, or a
 * project and a Command Terminal's owner key. It says an agent has controlled
 * this surface since the person's last press on it, and it follows the owner from
 * lane to pane to pop-out. It used to be keyed by cookie jar, the one fact main
 * could read from a guest before it loaded. A project's Command Terminals share a
 * jar, so an agent in one terminal had every pane in the others attached. A pane
 * now names its owner on its `<webview>` (`shared/browser/browser-guest-owner.ts`).
 *
 * It ends on the person's first trusted mouse press or key on the guest outside
 * a drive (`releaseAgentControl`), never on a timer: a page that redirects to
 * sign-in between two agent calls must still be covered. A press inside a
 * cross-origin iframe counts, which is why `index.ts` listens on
 * `before-mouse-event`: `input-event` never reports one.
 *
 * ## The debugger (decision 58)
 *
 * A person's page has no debugger attached. The press that ends the mark detaches
 * it, and an observe call on a page the person has detaches it again once the
 * last queued drive ends (`letGoOfPersonsPage`).
 */

/** Surfaces an agent has controlled since the person's last press, by project and owner key. */
const agentControlledOwners = new Set<string>();

/** Whose page each pane guest is. A guest with no entry (a lane, the Artifacts viewer) is never let go. */
const ownersByGuest = new WeakMap<WebContents, BrowserGuestOwner>();

/** Guests the debugger was detached from, until the agent's next call is told what that reset. */
const guestsLetGo = new WeakSet<WebContents>();

function controlKey(projectId: string, ownerKey: string): string {
  return JSON.stringify([projectId, ownerKey]);
}

/** Where an arm was asked for. Fixed values, sent as a report tag. */
export type PasskeyGuardSurface = 'lane' | 'drive' | 'created';

const passkeyGuardReporter = createChokepointReporter('browser_passkey_guard');

/** A fixed error for an install the guest refused, which the CDP helper reports as `false`. */
function installFailure(): Error {
  const error = new Error('The virtual passkey authenticator could not be installed');
  error.name = 'VirtualAuthenticatorInstallFailed';
  return error;
}

/**
 * An agent is driving or opening this owner's surface. The mark lasts until the
 * person's first press on one of its guests (`releaseAgentControl`) or until the
 * surface ends (`forgetAgentControl`).
 *
 * A Design agent's page is never marked (#1517). It is a lane, armed before its
 * first load and again by every drive, and no person ever presses it.
 */
export function markAgentControl(projectId: string | null, ownerKey: string | null): void {
  if (!projectId || !ownerKey) return;
  if (isDesignAgentBrowserOwner(ownerKey)) return;
  agentControlledOwners.add(controlKey(projectId, ownerKey));
}

/**
 * The surface ended. The task's work did (Done, a reset, a delete, from
 * `closeTaskWindows`), its Command Terminal did, the person or an agent closed the
 * browser, the page closed itself, the idle sweep closed it, the session that
 * owned an offscreen lane ended, or an open an agent asked for produced no page.
 * A guest built for the owner later starts as a person's pane.
 */
export function forgetAgentControl(projectId: string | null | undefined, ownerKey: string): void {
  if (!projectId) return;
  agentControlledOwners.delete(controlKey(projectId, ownerKey));
}

/** Whether an agent has controlled this owner's surface since the person's last press on it. */
export function isUnderAgentControl(projectId: string | null, ownerKey: string | null): boolean {
  if (!projectId || !ownerKey) return false;
  return agentControlledOwners.has(controlKey(projectId, ownerKey));
}

/**
 * Record whose page a pane guest is. Null records nothing. Asked at its construction, with the
 * owner the pane named, and again when it registers, with the project main resolved for its
 * session. Every later mark is made under that one, so the two have to agree.
 */
export function bindGuestOwner(guest: WebContents, owner: BrowserGuestOwner | null): void {
  if (owner) ownersByGuest.set(guest, owner);
}

/** Whether this guest belongs to a surface an agent controls. False for a guest with no owner. */
export function isGuestUnderAgentControl(guest: WebContents): boolean {
  const owner = ownersByGuest.get(guest);
  return owner !== undefined && isUnderAgentControl(owner.projectId, owner.ownerKey);
}

/** Whether this is a pane guest no agent controls. False for a lane, which has no bound owner. */
export function isPersonsPage(guest: WebContents): boolean {
  return ownersByGuest.has(guest) && !isGuestUnderAgentControl(guest);
}

/**
 * Attach CDP if needed and route this guest's passkey requests to the virtual
 * authenticator. Never throws: a guest that cannot be armed still loads, and
 * the failure is reported.
 */
export async function armGuest(guest: WebContents, surface: PasskeyGuardSurface): Promise<boolean> {
  if (guest.isDestroyed()) return false;
  if (!isDebuggerAttached(guest) && !attachDebugger(guest)) return false;
  return armAttachedGuest(guest, surface);
}

/** `armGuest` for a caller that has just attached the debugger itself (`withGuest`). */
export async function armAttachedGuest(guest: WebContents, surface: PasskeyGuardSurface): Promise<boolean> {
  const installed = await ensureVirtualAuthenticator(guest);
  // An install the person's press detached under is not a refusal: the page is theirs, unarmed on purpose.
  if (!installed && !guest.isDestroyed() && isDebuggerAttached(guest)) {
    passkeyGuardReporter.report(installFailure(), { tags: { surface } });
  }
  return installed;
}

/**
 * The person pressed a mouse button or a key on this guest: they are taking the
 * surface back, so the debugger comes off and their passkey requests go to the OS
 * again. Ignored during a drive, where an input event is the agent's own or one
 * the veil already swallows. The agent's next drive attaches and marks it again.
 */
export function releaseAgentControl(guest: WebContents): void {
  if (guest.isDestroyed() || isAgentDriving(guest.id)) return;
  const owner = ownersByGuest.get(guest);
  if (owner) agentControlledOwners.delete(controlKey(owner.projectId, owner.ownerKey));
  // Either one goes out in the same tick as the press, because the click that follows
  // the press is what asks for a passkey. A detach ends the virtual authenticator
  // with it, so the disable is for a page that has to stay attached.
  if (!letGoOfPersonsPage(guest)) void removeVirtualAuthenticator(guest);
}

/**
 * Detach the debugger from a pane guest no agent controls. Returns whether it did.
 *
 * Asked at the two moments a page can become the person's alone: their press, and
 * the end of the last queued drive (an observe call attaches without taking the
 * page). A call still running or queued keeps the debugger, and the end of that
 * drive asks again. A call that gave up before it took the page ends inside its own
 * burst, so the end of that burst asks again too.
 *
 * A page whose layout an agent is emulating stays attached. The override lives on
 * the debugger's session, so a detach would lay the page out at its real size
 * between the person's press and their release, under the click. The pane shows a
 * Reset chip for it, and the reset asks again (`releaseViewportOverride`). A pop-out
 * sized by resizing its window has nothing on that session, so it does not wait.
 *
 * Never a lane or Kangentic's own window, which the dev bridge attaches to:
 * neither has a bound owner.
 */
export function letGoOfPersonsPage(guest: WebContents): boolean {
  if (guest.isDestroyed() || !isPersonsPage(guest) || !isDebuggerAttached(guest)) return false;
  if (guestDriveDepth(guest.id) > 0) return false;
  if (isAgentDriving(guest.id)) {
    afterAgentInputBurst(guest.id, () => letGoOfPersonsPage(guest));
    return false;
  }
  if (getViewportOverride(guest.id)?.mechanism === 'device-emulation') return false;
  // The throttle itself lives on the session that ends here.
  forgetThrottleOwner(guest.id);
  detachDebugger(guest);
  guestsLetGo.add(guest);
  return true;
}

/**
 * Whether the debugger came off this guest since the agent's last call, which
 * reset everything that lived on it. Answers true once per detach, so `withGuest`
 * tells the agent once.
 */
export function takeDetachNotice(guest: WebContents): boolean {
  return guestsLetGo.delete(guest);
}

export function resetPasskeyGuardForTests(): void {
  agentControlledOwners.clear();
}
