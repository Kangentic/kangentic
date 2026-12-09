import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config/paths';
import { reportSyncWriteFailure } from '../config/write-failure-notice';
import { safeWriteJson } from '../safe-write';
import {
  bytesToHex,
  ed25519Sign,
  ed25519Verify,
  hexToBytes,
  signRosterEntry,
  verifyRosterEntry,
  type CapabilityVerb,
  type RosterDeviceEntry,
} from '@kangentic/protocol';
import type { BridgeIdentity } from './identity';
import { mobileBridgeReporter } from './mobile-bridge-report';
import { RefusalError } from '../../shared/error-reporting/refusal';
import type { MobileAccessLevel } from '../../shared/types';

/**
 * Persists the signed device roster to a global JSON file (like the
 * device identity, this represents the desktop installation, not any one
 * project). The roster - not the relay - is the source of truth for
 * who is paired; every entry read back off disk is re-verified against
 * the roster's own master signing key before being trusted, so a
 * corrupted or hand-edited roster file degrades to "that device drops
 * out" rather than silently trusting tampered data.
 */
const ROSTER_FILENAME = 'mobile-bridge-roster.json';

/** The write-failure latch's name for the roster: one notice per outage, whichever step failed. */
const ROSTER_WRITE_SOURCE = 'mobile_bridge_roster';

/**
 * What the desktop alone knows about a paired phone: its permission level and
 * whether the mobile dev rig added it.
 *
 * Kept BESIDE the protocol's signed entry, under a signature of its own, and
 * never inside `encodeRosterEntryForSigning`. The roster file lives in the
 * shared config directory, so a dev build, an installed release and an older
 * build all read it. Had these fields joined the protocol signature, an older
 * build would fail every entry's check, drop the phone, and save the shorter
 * roster on its next write, which unpairs the phone for good. As it is, an
 * older build reads past the extra fields, drops them on its next write, and
 * the phone stays paired and reads as Full control here, as it did before.
 * An older build's launch also grants every phone every verb again, so a
 * narrowed phone that build opens comes back here as Full control.
 *
 * The gap this leaves: a local process that strips the fields turns a
 * narrowed phone back into Full control. It still cannot add a device, which
 * is what the roster signature is there to stop. A level whose own signature
 * fails reads as Custom, so a hand-edited level never widens at launch.
 */
export interface DeviceAccess {
  accessLevel: MobileAccessLevel;
  addedByDevRig: boolean;
}

/** A verified roster entry together with its desktop-side access fields. */
export type PairedRosterDevice = RosterDeviceEntry & DeviceAccess;

/** The protocol's DeviceRoster with each entry's access fields attached. */
export interface PairedDeviceRoster {
  masterSigningPublicKey: Uint8Array;
  devices: PairedRosterDevice[];
}

const LEGACY_ACCESS: DeviceAccess = { accessLevel: 'full', addedByDevRig: false };
const TAMPERED_ACCESS: DeviceAccess = { accessLevel: 'custom', addedByDevRig: false };
const ACCESS_SIGNATURE_DOMAIN = 'kangentic-roster-access-v1';
const DEV_RIG_MARK = 'dev-rig';

interface StoredRosterEntry {
  deviceId: string;
  staticPublicKeyHex: string;
  displayName: string;
  capabilities: CapabilityVerb[];
  pairedAt: string;
  expiresAt: string | null;
  signatureHex: string;
  /** Absent on an entry written before levels, or rewritten by an older build: reads as Full control. */
  accessLevel?: MobileAccessLevel;
  addedBy?: typeof DEV_RIG_MARK;
  accessSignatureHex?: string;
}

interface StoredRoster {
  masterSigningPublicKeyHex: string;
  devices: StoredRosterEntry[];
}

function rosterPath(): string {
  return path.join(PATHS.configDir, ROSTER_FILENAME);
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

/** The bytes an access signature covers. The domain tag keeps it from ever passing as a roster entry signature, and the key binds it to this one phone. */
function encodeAccessForSigning(deviceId: string, staticPublicKey: Uint8Array, access: DeviceAccess): Uint8Array {
  const encoder = new TextEncoder();
  const parts = [
    lengthPrefixed(encoder.encode(ACCESS_SIGNATURE_DOMAIN)),
    lengthPrefixed(encoder.encode(deviceId)),
    lengthPrefixed(staticPublicKey),
    lengthPrefixed(encoder.encode(access.accessLevel)),
    lengthPrefixed(encoder.encode(access.addedByDevRig ? DEV_RIG_MARK : '')),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function isAccessLevel(value: unknown): value is MobileAccessLevel {
  return value === 'full' || value === 'view' || value === 'custom';
}

function toStoredEntry(entry: PairedRosterDevice, masterSigningSecretKey: Uint8Array): StoredRosterEntry {
  const access: DeviceAccess = { accessLevel: entry.accessLevel, addedByDevRig: entry.addedByDevRig };
  return {
    deviceId: entry.deviceId,
    staticPublicKeyHex: bytesToHex(entry.staticPublicKey),
    displayName: entry.displayName,
    capabilities: entry.capabilities,
    pairedAt: entry.pairedAt,
    expiresAt: entry.expiresAt,
    signatureHex: bytesToHex(entry.signature),
    accessLevel: entry.accessLevel,
    ...(entry.addedByDevRig ? { addedBy: DEV_RIG_MARK } : {}),
    accessSignatureHex: bytesToHex(
      ed25519Sign(encodeAccessForSigning(entry.deviceId, entry.staticPublicKey, access), masterSigningSecretKey),
    ),
  };
}

function fromStoredEntry(stored: StoredRosterEntry): RosterDeviceEntry {
  return {
    deviceId: stored.deviceId,
    staticPublicKey: hexToBytes(stored.staticPublicKeyHex),
    displayName: stored.displayName,
    capabilities: stored.capabilities,
    pairedAt: stored.pairedAt,
    expiresAt: stored.expiresAt,
    signature: hexToBytes(stored.signatureHex),
  };
}

/** The access fields a stored entry carries, checked against its own signature. */
function readStoredAccess(stored: StoredRosterEntry, entry: RosterDeviceEntry, masterSigningPublicKey: Uint8Array): DeviceAccess {
  if (stored.accessLevel === undefined && stored.addedBy === undefined && stored.accessSignatureHex === undefined) return LEGACY_ACCESS;
  if (!isAccessLevel(stored.accessLevel) || typeof stored.accessSignatureHex !== 'string') return TAMPERED_ACCESS;
  const access: DeviceAccess = { accessLevel: stored.accessLevel, addedByDevRig: stored.addedBy === DEV_RIG_MARK };
  try {
    const signature = hexToBytes(stored.accessSignatureHex);
    const valid = ed25519Verify(signature, encodeAccessForSigning(entry.deviceId, entry.staticPublicKey, access), masterSigningPublicKey);
    return valid ? access : TAMPERED_ACCESS;
  } catch {
    // report-ok: a malformed signature is a hand-edited file, the same outcome as a failed check,
    // and it reads as Custom so nothing widens. The roster entry itself verified above.
    return TAMPERED_ACCESS;
  }
}

function emptyRoster(identity: BridgeIdentity): PairedDeviceRoster {
  return { masterSigningPublicKey: identity.masterSigningKeyPair.publicKey, devices: [] };
}

/** A read that failed because there is no file: the path, or a folder on it, does not exist. */
export function isAbsentFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * One read of the roster file. `unreadable` holds the error when the file is
 * there and the read itself failed (a lock, a permission, a volume that went
 * away): the file may be whole, so nothing may be written over it on the
 * strength of this read. A file that reads but will not parse has nothing left
 * to keep, and is an empty roster like a missing one.
 */
interface RosterRead {
  roster: PairedDeviceRoster;
  unreadable: unknown;
}

function readRoster(identity: BridgeIdentity, reportUnreadable: boolean): RosterRead {
  let raw: string;
  try {
    raw = fs.readFileSync(rosterPath(), 'utf8');
  } catch (error) {
    // No file is the normal state before the first pairing.
    if (isAbsentFile(error)) return { roster: emptyRoster(identity), unreadable: null };
    // Every paired phone reads as unpaired for as long as this lasts. A caller
    // about to write reports it as the write that could not be made instead.
    if (reportUnreadable) mobileBridgeReporter.report(error, { tags: { stage: 'roster_load' } });
    console.warn('[mobile-bridge/roster-store] the roster could not be read:', error);
    return { roster: emptyRoster(identity), unreadable: error };
  }
  try {
    const stored = JSON.parse(raw) as StoredRoster;
    const masterSigningPublicKey = hexToBytes(stored.masterSigningPublicKeyHex);
    const devices: PairedRosterDevice[] = [];
    for (const storedEntry of stored.devices) {
      const entry = fromStoredEntry(storedEntry);
      if (!verifyRosterEntry(masterSigningPublicKey, entry)) continue;
      devices.push({ ...entry, ...readStoredAccess(storedEntry, entry, masterSigningPublicKey) });
    }
    return { roster: { masterSigningPublicKey, devices }, unreadable: null };
  } catch (error) {
    // The file is there and will not parse, so every paired phone is unpaired
    // and has to pair again.
    mobileBridgeReporter.report(error, { tags: { stage: 'roster_load' } });
    console.warn('[mobile-bridge/roster-store] failed to parse the roster, starting empty:', error);
    return { roster: emptyRoster(identity), unreadable: null };
  }
}

export function loadRoster(identity: BridgeIdentity): PairedDeviceRoster {
  return readRoster(identity, true).roster;
}

/**
 * The roster a change is applied to, and whether the change may be saved.
 *
 * A read that failed fell back to an empty roster. Saving a change made to that
 * would replace a file that may be whole with one device, or none, and unpair
 * every other phone. So the change is not saved, and the user is told the way a
 * failed write tells them (`reportSyncWriteFailure`): to them it is the same
 * thing, a pairing or a revoke that did not reach the disk.
 */
function rosterToChange(identity: BridgeIdentity): { roster: PairedDeviceRoster; maySave: boolean } {
  const { roster, unreadable } = readRoster(identity, false);
  if (unreadable === null) return { roster, maySave: true };
  reportSyncWriteFailure(unreadable, ROSTER_WRITE_SOURCE, { stage: 'read_before_write' });
  return { roster, maySave: false };
}

function saveRoster(identity: BridgeIdentity, roster: PairedDeviceRoster): void {
  const masterSigningSecretKey = identity.masterSigningKeyPair.secretKey;
  const stored: StoredRoster = {
    masterSigningPublicKeyHex: bytesToHex(roster.masterSigningPublicKey),
    devices: roster.devices.map((device) => toStoredEntry(device, masterSigningSecretKey)),
  };
  // Degrades rather than throws: a pair/rename/revoke must not reject on an
  // unwritable config directory. The shared write-failure-notice latch tells
  // the user once (see safe-write.ts).
  safeWriteJson(rosterPath(), stored, ROSTER_WRITE_SOURCE);
}

export interface AddDeviceInput {
  deviceId: string;
  staticPublicKey: Uint8Array;
  displayName: string;
  capabilities: CapabilityVerb[];
  expiresAt: string | null;
  /** Defaults to Full control, what pairing grants. */
  accessLevel?: MobileAccessLevel;
  /** True only for the phone the mobile dev rig adds. */
  addedByDevRig?: boolean;
}

/** Signs `entryInput` and splices it into the roster in place of any existing entry for the same deviceId. The shared tail of addOrReplaceDevice/setDeviceCapabilities/setDeviceDisplayName/markDevRigDevice - what differs between them is only which fields change and whether pairedAt gets restamped. */
function replaceDeviceEntry(
  identity: BridgeIdentity,
  entryInput: Omit<RosterDeviceEntry, 'signature'>,
  access: DeviceAccess,
): PairedDeviceRoster {
  const { roster, maySave } = rosterToChange(identity);
  const entry: PairedRosterDevice = { ...signRosterEntry(identity.masterSigningKeyPair.secretKey, entryInput), ...access };
  const nextRoster: PairedDeviceRoster = {
    ...roster,
    devices: [...roster.devices.filter((device) => device.deviceId !== entryInput.deviceId), entry],
  };
  if (maySave) saveRoster(identity, nextRoster);
  return nextRoster;
}

export function addOrReplaceDevice(identity: BridgeIdentity, input: AddDeviceInput): PairedDeviceRoster {
  return replaceDeviceEntry(
    identity,
    {
      deviceId: input.deviceId,
      staticPublicKey: input.staticPublicKey,
      displayName: input.displayName,
      capabilities: input.capabilities,
      pairedAt: new Date().toISOString(),
      expiresAt: input.expiresAt,
    },
    { accessLevel: input.accessLevel ?? 'full', addedByDevRig: input.addedByDevRig ?? false },
  );
}

/** The signed fields of an existing entry, ready to be signed again with one of them changed. */
function entryFields(existing: RosterDeviceEntry): Omit<RosterDeviceEntry, 'signature'> {
  return {
    deviceId: existing.deviceId,
    staticPublicKey: existing.staticPublicKey,
    displayName: existing.displayName,
    capabilities: existing.capabilities,
    pairedAt: existing.pairedAt,
    expiresAt: existing.expiresAt,
  };
}

/**
 * The paired device a rename or a capability change signs again, or null when
 * the roster would not read. Whether the device is paired is unknown then, and
 * its entry cannot be signed again without the key the file holds, so the
 * change is dropped and the user is told as for any change that did not reach
 * the disk (`rosterToChange`). Only a roster that did read can say a device is
 * not paired, which is the refusal.
 */
function deviceToChange(identity: BridgeIdentity, deviceId: string): { roster: PairedDeviceRoster; existing: PairedRosterDevice | null } {
  const { roster, maySave } = rosterToChange(identity);
  if (!maySave) return { roster, existing: null };
  const existing = roster.devices.find((device) => device.deviceId === deviceId);
  if (!existing) throw new RefusalError(`No such paired device: ${deviceId}`);
  return { roster, existing };
}

/** Capabilities are part of the signed payload, so changing them re-signs the entry, and the level is saved with them. Preserves the original pairedAt - a capability change (including the launch grant) is not a re-pairing. */
export function setDeviceCapabilities(
  identity: BridgeIdentity,
  deviceId: string,
  capabilities: CapabilityVerb[],
  accessLevel: MobileAccessLevel,
): PairedDeviceRoster {
  const { roster, existing } = deviceToChange(identity, deviceId);
  if (!existing) return roster;
  return replaceDeviceEntry(identity, { ...entryFields(existing), capabilities }, { accessLevel, addedByDevRig: existing.addedByDevRig });
}

/** Display name is part of the signed payload too, so renaming re-signs the entry. Preserves the original pairedAt - a rename is not a re-pairing. */
export function setDeviceDisplayName(identity: BridgeIdentity, deviceId: string, displayName: string): PairedDeviceRoster {
  const { roster, existing } = deviceToChange(identity, deviceId);
  if (!existing) return roster;
  return replaceDeviceEntry(
    identity,
    { ...entryFields(existing), displayName },
    { accessLevel: existing.accessLevel, addedByDevRig: existing.addedByDevRig },
  );
}

/** Marks an entry the mobile dev rig owns, for one written before the mark existed, and sets its name. Its permissions and level stay as they are. */
export function markDevRigDevice(identity: BridgeIdentity, deviceId: string, displayName: string): PairedDeviceRoster {
  const { roster, existing } = deviceToChange(identity, deviceId);
  if (!existing) return roster;
  return replaceDeviceEntry(identity, { ...entryFields(existing), displayName }, { accessLevel: existing.accessLevel, addedByDevRig: true });
}

/**
 * Revocation = drop the device from the roster AND rotate the desktop's
 * own static identity key. Removal without rekey is not revocation: a
 * revoked device that already completed a Noise KK handshake could
 * otherwise still authenticate against future sessions as long as the
 * desktop's static key is unchanged, since KK's mutual authentication
 * only proves possession of the OLD key pair, which revocation from the
 * roster alone does not invalidate. This function only owns the roster
 * side; the caller (mobile-bridge-service) is responsible for rotating
 * and re-persisting the identity and restarting the relay connection.
 */
export function revokeDevice(identity: BridgeIdentity, deviceId: string): PairedDeviceRoster {
  const { roster, maySave } = rosterToChange(identity);
  const nextRoster: PairedDeviceRoster = { ...roster, devices: roster.devices.filter((device) => device.deviceId !== deviceId) };
  if (maySave) saveRoster(identity, nextRoster);
  return nextRoster;
}

export function clearRoster(): void {
  // rmSync with force ignores a missing file.
  try {
    fs.rmSync(rosterPath(), { force: true });
  } catch (error) {
    // report-ok: a transient Windows file lock leaves the roster in place and
    // the clear does not throw. Nothing in the app calls this clear yet, only
    // tests, so no flow depends on it.
    console.warn('[mobile-bridge/roster-store] failed to clear roster:', error);
  }
}
