import { msg } from '@lingui/core/runtime-macro';
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { relayHealthUrl, validateRelayUrl } from '../../../shared/mobile-bridge/relay';
import { probeFailureStatus } from '../../agent/shared/server-probe-messages';
import { translateText } from '../../i18n/main-i18n';
import type {
  MobileBridgeStatus,
  MobileCapabilityVerb,
  MobilePairedDevice,
  MobilePairingConfirmedPayload,
  MobilePairingEndedPayload,
  MobilePairingSasPayload,
  MobileStartPairingResult,
  RemoteServerStatus,
} from '../../../shared/types';
import type { IpcContext } from '../ipc-context';

/** "Test connection" in the Mobile Devices tab must never hang against a black-holed relay. */
const RELAY_TEST_TIMEOUT_MS = 5000;

/**
 * Machine-global, not project-scoped - these channels take no trailing
 * projectId and are unaffected by the project-scoped-ipc mutation set
 * (see .claude/rules/project-scoped-ipc.md).
 */
export function registerMobileBridgeHandlers(context: IpcContext): void {
  const service = context.mobileBridgeService;

  // Both reads wait for the service's one-time secure-storage warm-up (the
  // identity is read through safeStorage's async API), so a settings tab opened
  // in the first moments of a run never shows "secure storage unavailable" or
  // an empty device list that is only not loaded yet.
  ipcMain.handle(IPC.MOBILE_GET_STATUS, async (): Promise<MobileBridgeStatus> => {
    await service.whenStorageReady();
    return service.getStatus();
  });

  ipcMain.handle(IPC.MOBILE_START_PAIRING, async (): Promise<MobileStartPairingResult> => {
    const { qrUri, qrPayload } = await service.startPairing();
    return { qrUri, expiresAt: qrPayload.expiresAt };
  });

  ipcMain.handle(IPC.MOBILE_CANCEL_PAIRING, () => {
    service.cancelPairing();
  });

  ipcMain.handle(IPC.MOBILE_LIST_DEVICES, async (): Promise<MobilePairedDevice[]> => {
    await service.whenStorageReady();
    return service.listDevices();
  });

  // The set the bottom panel suspends its terminals for. The push below keeps
  // it current; this invoke seeds a renderer that mounts after the phone
  // already subscribed (app start with a connected phone, window reload).
  ipcMain.handle(IPC.MOBILE_GET_TERMINAL_STREAMS, (): string[] => service.terminalStreamedSessionIds());

  ipcMain.handle(IPC.MOBILE_REVOKE_DEVICE, (_event, deviceId: string) => {
    service.revokeDevice(deviceId);
  });

  ipcMain.handle(IPC.MOBILE_RENAME_DEVICE, (_event, deviceId: string, displayName: string) => {
    service.renameDevice(deviceId, displayName);
  });

  ipcMain.handle(IPC.MOBILE_SET_DEVICE_CAPABILITIES, (_event, deviceId: string, capabilities: MobileCapabilityVerb[]) => {
    service.setDeviceCapabilities(deviceId, capabilities);
  });

  // Structurally a probe (mirrors AGENT_PROBE_EXECUTION_SERVER in
  // handlers/system.ts), not a service delegation like this file's other
  // handlers - it validates and fetches a candidate URL rather than reading
  // or touching MobileBridgeService state. Takes the URL as an argument
  // since testing BEFORE committing a save is the point, so it re-runs
  // validateRelayUrl server-side rather than trusting the renderer's input.
  // Never throws: every failure mode resolves to { reachable: false, reason }.
  ipcMain.handle(IPC.MOBILE_TEST_RELAY, async (_event, relayUrl: string): Promise<RemoteServerStatus> => {
    const validation = validateRelayUrl(relayUrl);
    if (!validation.ok) return { reachable: false, reason: translateText(validation.reason) };
    try {
      const startedAt = performance.now();
      const response = await fetch(relayHealthUrl(validation.normalized), {
        method: 'GET',
        signal: AbortSignal.timeout(RELAY_TEST_TIMEOUT_MS),
      });
      // Read the clock the moment the headers land, before the body is
      // consumed, so the number is the relay's time-to-respond. It is the FULL
      // cost of a cold request (DNS + TLS + response), not a warm round trip,
      // which is the honest figure for "what does dialing this relay cost".
      const latencyMs = Math.round(performance.now() - startedAt);
      if (!response.ok) {
        const status = String(response.status);
        return { reachable: false, reason: translateText(msg`Relay responded with HTTP ${{ status }}`) };
      }
      // Any 2xx counts as reachable, and `version` is optional in the body:
      // a relay that reports none (self-hosted, or older than the field) is
      // still working, so requiring it would report it as unreachable.
      // report-ok: a relay whose health body is not JSON still answered, and reads as no version.
      const body = (await response.json().catch(() => null)) as { version?: string } | null;
      return { reachable: true, version: body?.version ?? null, latencyMs };
    } catch (error) {
      // report-ok: a relay that is down or slow is the answer, and the Test result beside
      // the relay field shows this reason.
      return probeFailureStatus(error);
    }
  });

  const sendIfWindowAlive = (channel: string, ...args: unknown[]): void => {
    if (!context.mainWindow.isDestroyed()) context.mainWindow.webContents.send(channel, ...args);
  };

  service.on('pairingSas', (payload: { sas: { digits: string }; phoneStaticPublicKeyHex: string }) => {
    const pushPayload: MobilePairingSasPayload = {
      digits: payload.sas.digits,
      phoneStaticPublicKeyHex: payload.phoneStaticPublicKeyHex,
    };
    sendIfWindowAlive(IPC.MOBILE_PAIRING_SAS, pushPayload);
  });

  service.on('pairingConfirmed', (payload: MobilePairingConfirmedPayload) => {
    sendIfWindowAlive(IPC.MOBILE_PAIRING_CONFIRMED, payload);
  });

  service.on('pairingEnded', (payload: MobilePairingEndedPayload) => {
    sendIfWindowAlive(IPC.MOBILE_PAIRING_ENDED, payload);
  });

  service.on('stateChanged', () => {
    sendIfWindowAlive(IPC.MOBILE_STATE_CHANGED);
  });

  service.on('terminalStreamsChanged', (sessionIds: string[]) => {
    sendIfWindowAlive(IPC.MOBILE_TERMINAL_STREAMS_CHANGED, sessionIds);
  });
}
