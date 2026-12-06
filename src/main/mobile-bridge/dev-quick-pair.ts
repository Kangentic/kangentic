/**
 * Dev-only instant pairing for the mobile companion's local dev rig - the
 * "hot path" that skips the QR/SAS ceremony entirely when BOTH sides are
 * development builds on the same machine.
 *
 * How it works: while the bridge is enabled in a dev build, this module
 * mirrors a tiny handshake through the repo's gitignored `.kangentic/`
 * directory. The desktop writes `mobile-dev-pairing/desktop.json` (its
 * static public key + relay URL); the mobile repo's dev rig reads it,
 * writes `mobile-dev-pairing/phone.json` (the rig's persistent dev phone
 * public key), and this module adopts that key straight into the signed
 * device roster at Full control, as "Dev phone" with the dev-rig mark. The rig then hands the
 * matching phone SECRET key to the app through a dev-only env var, and
 * the ongoing session connects with no in-app pairing.
 *
 * Security posture: this is a deliberate dev backdoor and must never exist
 * in production. `MobileBridgeService` constructs this class only behind a
 * `__KANGENTIC_DEV__ ? new DevQuickPair(...) : null` guard, not as an
 * unconditional field initializer - gating only the later `.reconcile()`
 * call is NOT enough, since esbuild's dead-code elimination cannot drop a
 * class that is still constructed unconditionally even if none of its
 * methods are ever invoked. With construction itself gated, esbuild
 * dead-code-eliminates this whole module from packaged builds. The exchange
 * only trusts files inside this repo checkout on the developer's own
 * machine, and only PUBLIC keys cross it. The QR/SAS ceremony remains the
 * only pairing path everywhere else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { bytesToHex, CAPABILITY_VERBS, hexToBytes } from '@kangentic/protocol';
import type { BridgeIdentity } from './identity';
import { addOrReplaceDevice, loadRoster, markDevRigDevice } from './roster-store';
import { safeWriteJson } from '../safe-write';

const DESKTOP_FILE = 'desktop.json';
const PHONE_FILE = 'phone.json';
const DEV_DEVICE_DISPLAY_NAME = 'Dev phone';
/** The name the rig gave its phone before "Dev phone". An entry still carrying it is renamed; any other name is the owner's own. */
const LEGACY_DEV_DEVICE_DISPLAY_NAME = 'Dev Quick Pair';

export interface DevQuickPairDeps {
  /** ensureIdentity - creating the identity here is fine: enabling the dev quick pair is as deliberate as clicking "Pair a device". */
  getIdentity: () => BridgeIdentity;
  getRelayUrl: () => string;
  /** Roster changed under the service's feet: re-sync sessions and refresh the settings UI. */
  onRosterChanged: () => void;
}

interface PhoneFilePayload {
  phonePublicKey: string;
}

function devPairingDir(): string {
  // In dev, electron-forge runs with cwd at the repo root; .kangentic/ is
  // the repo's gitignored per-project data directory.
  //
  // Inlined rather than a module-level const: a top-level `const x =
  // path.join(...)` is a function CALL, which esbuild's tree-shaking keeps
  // even when x has zero references (it cannot prove the call is
  // side-effect-free), so an unused top-level const would survive into the
  // production bundle as a dangling string literal even after this whole
  // module becomes otherwise unreachable dead code. Inlining moves the call
  // inside this function body, so it is eliminated together with the
  // function when nothing calls it.
  return path.resolve(process.cwd(), path.join('.kangentic', 'mobile-dev-pairing'));
}

export class DevQuickPair {
  private readonly deps: DevQuickPairDeps;
  private watcher: fs.FSWatcher | null = null;
  private lastAdoptedKeyHex: string | null = null;

  constructor(deps: DevQuickPairDeps) {
    this.deps = deps;
  }

  /** Idempotent; called from every bridge reconcile in dev builds. */
  reconcile(enabled: boolean): void {
    if (!enabled) {
      this.stop();
      return;
    }
    try {
      this.publishDesktopFile();
      this.adoptPhoneFile();
      this.startWatching();
    } catch (error) {
      // report-ok: dev builds only. The service constructs this class behind __KANGENTIC_DEV__,
      // so no packaged build runs it, and the developer reads this warning.
      console.warn('[mobile-bridge/dev-quick-pair] reconcile failed:', error);
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
  }

  private publishDesktopFile(): void {
    const identity = this.deps.getIdentity();
    const payload = {
      desktopStaticPublicKey: bytesToHex(identity.staticKeyPair.publicKey),
      relayUrl: this.deps.getRelayUrl(),
    };
    // Degrades rather than throws (see safe-write.ts) - dev-only either way,
    // and reconcile()'s own try/catch already tolerated a write failure here.
    safeWriteJson(path.join(devPairingDir(), DESKTOP_FILE), payload, 'mobile_bridge_dev_quick_pair');
  }

  private readPhoneFile(): PhoneFilePayload | null {
    const phonePath = path.join(devPairingDir(), PHONE_FILE);
    if (!fs.existsSync(phonePath)) return null;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(phonePath, 'utf8'));
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        typeof (parsed as PhoneFilePayload).phonePublicKey === 'string' &&
        /^[0-9a-f]{64}$/.test((parsed as PhoneFilePayload).phonePublicKey)
      ) {
        return parsed as PhoneFilePayload;
      }
    } catch (error) {
      // report-ok: dev builds only. The rig's phone.json is half written or malformed, and the
      // watcher reads it again on the rig's next write.
      console.warn('[mobile-bridge/dev-quick-pair] unreadable phone.json:', error);
    }
    return null;
  }

  /**
   * Adds the rig's dev phone to the roster at Full control, marked as the
   * rig's (the Dev badge) - deviceId is the phone key hex, same convention as
   * SAS pairing. A phone already in the roster keeps its permissions, level
   * and name: the owner may have narrowed or renamed it, and a rig run must
   * not undo that. An entry from before the mark existed gets the mark, and
   * the rig's old default name becomes "Dev phone".
   */
  private adoptPhoneFile(): void {
    const phone = this.readPhoneFile();
    if (!phone || phone.phonePublicKey === this.lastAdoptedKeyHex) return;

    const identity = this.deps.getIdentity();
    const existing = loadRoster(identity).devices.find((device) => device.deviceId === phone.phonePublicKey);
    this.lastAdoptedKeyHex = phone.phonePublicKey;
    if (existing) {
      if (existing.addedByDevRig) return;
      const displayName = existing.displayName === LEGACY_DEV_DEVICE_DISPLAY_NAME ? DEV_DEVICE_DISPLAY_NAME : existing.displayName;
      markDevRigDevice(identity, existing.deviceId, displayName);
      this.deps.onRosterChanged();
      return;
    }

    addOrReplaceDevice(identity, {
      deviceId: phone.phonePublicKey,
      staticPublicKey: hexToBytes(phone.phonePublicKey),
      displayName: DEV_DEVICE_DISPLAY_NAME,
      capabilities: [...CAPABILITY_VERBS],
      accessLevel: 'full',
      addedByDevRig: true,
      expiresAt: null,
    });
    console.log(`[mobile-bridge/dev-quick-pair] adopted dev phone ${phone.phonePublicKey.slice(0, 12)}... at Full control`);
    this.deps.onRosterChanged();
  }

  private startWatching(): void {
    if (this.watcher) return;
    try {
      const watcher = fs.watch(devPairingDir(), (eventType, filename) => {
        if (filename === PHONE_FILE) {
          // A fresh rig run may rewrite the same key; force re-evaluation.
          this.lastAdoptedKeyHex = null;
          this.adoptPhoneFile();
        }
      });
      // Node emits 'error' after closing the handle itself, and an emit with
      // no listener throws in main (Sentry DESKTOP-58, from the diff watcher).
      // Release the dead watcher so the next startWatching() can arm again.
      watcher.on('error', (error: NodeJS.ErrnoException) => {
        console.warn(`[mobile-bridge/dev-quick-pair] the pairing directory watch failed (${error.code ?? 'no code'})`);
        try {
          watcher.close();
        } catch {
          // report-ok: Node released the handle before emitting; a dev-only watch.
        }
        if (this.watcher === watcher) this.watcher = null;
      });
      this.watcher = watcher;
    } catch (error) {
      // report-ok: dev builds only. With no watch, a phone.json written later is adopted on the
      // next bridge reconcile, which reads the file again.
      console.warn('[mobile-bridge/dev-quick-pair] could not watch the pairing directory:', error);
    }
  }
}
