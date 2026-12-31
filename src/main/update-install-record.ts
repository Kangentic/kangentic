/**
 * What this computer knows about installing updates, kept across the restart an
 * install is (task #1565): the version that finished downloading, the version
 * the launch install already tried, and what started the last install.
 *
 * Each write goes to disk before the app exits, so `update_outcome` can name the
 * trigger on the next launch, and a failing installer cannot run on every launch.
 * No Electron here, so the unit tier drives it on a temp folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config/paths';
import { safeWriteJson } from './safe-write';

/** What started an install: a normal quit, Restart to update, or the launch install. */
export type UpdateTriggerWord = 'quit' | 'restart' | 'launch';
const TRIGGER_WORDS: ReadonlySet<unknown> = new Set<UpdateTriggerWord>(['quit', 'restart', 'launch']);

export interface UpdateTrigger {
  word: UpdateTriggerWord;
  /** The version being installed. */
  version: string;
  /** When the install started, in ms since the epoch. */
  startedAt: number;
  /** The installer's process, known only for a launch install. */
  installerPid?: number;
}

export interface UpdateInstallRecord {
  /** The newest version whose download finished. */
  downloadedVersion?: string;
  /** The one version the launch install has tried. It is never tried twice. */
  triedAtLaunch?: string;
  trigger?: UpdateTrigger;
}

function recordFile(): string {
  return path.join(PATHS.configDir, 'update-install.json');
}

function readTrigger(value: unknown): UpdateTrigger | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { word, version, startedAt, installerPid } = value as Record<string, unknown>;
  if (!TRIGGER_WORDS.has(word) || typeof version !== 'string' || typeof startedAt !== 'number') return undefined;
  return {
    word: word as UpdateTriggerWord,
    version,
    startedAt,
    ...(typeof installerPid === 'number' ? { installerPid } : {}),
  };
}

/** The saved record. A missing or unreadable file reads as an empty one, which installs nothing at launch. */
export function readUpdateInstallRecord(): UpdateInstallRecord {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(recordFile(), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const { downloadedVersion, triedAtLaunch, trigger: savedTrigger } = parsed as Record<string, unknown>;
    const trigger = readTrigger(savedTrigger);
    return {
      ...(typeof downloadedVersion === 'string' ? { downloadedVersion } : {}),
      ...(typeof triedAtLaunch === 'string' ? { triedAtLaunch } : {}),
      ...(trigger ? { trigger } : {}),
    };
  } catch {
    // report-ok: no file before the first download, and a torn one only skips the launch install
    return {};
  }
}

/** Merge `patch` into the saved record. False when it did not reach the disk (already reported). */
export function patchUpdateInstallRecord(patch: UpdateInstallRecord): boolean {
  return safeWriteJson(recordFile(), { ...readUpdateInstallRecord(), ...patch }, 'update_install_record');
}

/** What installed `runningVersion`, or `unknown` when nothing here started that install. */
export function updateTriggerFor(runningVersion: string): UpdateTriggerWord | 'unknown' {
  const { trigger } = readUpdateInstallRecord();
  return trigger?.version === runningVersion ? trigger.word : 'unknown';
}
