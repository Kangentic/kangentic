import path from 'node:path';
import { relativeStaysInside } from '../shared/path-containment';
import fs from './original-fs';

/**
 * What kept a file or folder on disk, as a fixed word for a report:
 *
 * - `no_access`: it cannot even be read. Its rights deny this user, or it is
 *   marked for deletion while another program still has it open. Windows answers
 *   the two the same way in every call (measured, see worktree-lifecycle.md), so
 *   this never means "will not go away".
 * - `no_delete`: it can be read and not deleted. Its rights say so, or a program
 *   is running from it (a running `.exe`, a loaded `.node`).
 * - `no_delete_cleared`: the same, after the macOS access rules on the copy were
 *   cleared, so no rule the clear reaches was the cause. It leaves three alone: one
 *   on a file with a second name elsewhere, one on a link itself, and one on the
 *   folder the copy is in (`access-rules.ts`).
 * - `held`: another program has it open.
 * - `other`: anything else.
 */
export type RemovalBlock = 'no_access' | 'no_delete' | 'no_delete_cleared' | 'held' | 'other';

/** Errors of a delete that ran after the access rules were cleared. Their errno cannot say so. */
const errorsAfterRulesCleared = new WeakSet<object>();

/** Note that `error` came from a delete that ran after the access rules were cleared. */
export function markRulesCleared(error: unknown): void {
  if (error instanceof Error) errorsAfterRulesCleared.add(error);
}

/** The calls that only read an entry, so a refusal of one is a refusal to read it. */
const READING_SYSCALLS: ReadonlySet<string> = new Set(['readlink', 'scandir', 'opendir', 'lstat', 'stat']);

/** Whether an errno says access was refused, rather than that the entry is in use. */
export function isAccessRefusal(code: unknown): boolean {
  return code === 'EPERM' || code === 'EACCES';
}

/** The filesystem's own error: a removal that ran out of time carries it as its cause. */
function filesystemErrorOf(error: unknown): NodeJS.ErrnoException | undefined {
  const outer = error as NodeJS.ErrnoException | undefined;
  if (outer?.code === undefined && outer?.cause instanceof Error) return outer.cause;
  return outer;
}

/**
 * Classify a removal's final error, once its retries are over. Never the first
 * one, since a hold that is about to end can answer the same. Reads the path on
 * this computer, so never call it with a path on an SSH host.
 */
export async function removalBlockOf(error: unknown): Promise<RemovalBlock> {
  const block = await classifyRemoval(error);
  const failure = filesystemErrorOf(error);
  return block === 'no_delete' && failure && errorsAfterRulesCleared.has(failure) ? 'no_delete_cleared' : block;
}

async function classifyRemoval(error: unknown): Promise<RemovalBlock> {
  const failure = filesystemErrorOf(error);
  if (failure?.code === 'EBUSY') return 'held';
  if (!isAccessRefusal(failure?.code)) return 'other';
  // The call decides before the probe does: on macOS and Linux a folder that cannot be
  // listed still answers `readlink`.
  if (failure?.syscall && READING_SYSCALLS.has(failure.syscall)) return 'no_access';
  if (!failure?.path) return 'no_delete';
  try {
    await fs.promises.readlink(failure.path);
    return 'no_delete';
  } catch (probeError) {
    // report-ok: the probe's answer is its error. EINVAL is an entry that can be read and is no
    // link, and the caller reports the removal that failed.
    const probeCode = (probeError as NodeJS.ErrnoException).code;
    if (isAccessRefusal(probeCode)) return 'no_access';
    // Gone by now: it was marked for deletion, and the program that held it let go.
    return probeCode === 'ENOENT' ? 'other' : 'no_delete';
  }
}

/**
 * The entry inside `folder` a failed removal stopped at, for a message that names
 * it, or undefined when the error names none or names `folder` itself.
 */
export function blockedPathInside(folder: string, error: unknown): string | undefined {
  const failedPath = filesystemErrorOf(error)?.path;
  if (!failedPath) return undefined;
  const relative = path.relative(path.resolve(folder), path.resolve(failedPath));
  return relative !== '' && relativeStaysInside(relative) ? failedPath : undefined;
}
