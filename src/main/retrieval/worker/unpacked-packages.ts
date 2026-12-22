/**
 * What a packaged app should have on disk beside its sqlite-vec file, for a report of that file
 * missing (Sentry DESKTOP-4Q). One missing package is a file something removed. Several are an
 * update that stopped partway, which the two facts about sqlite-vec alone could not say.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { UnpackedMissingBucket } from './protocol';

/** How long the worker waits before it looks for a missing sqlite-vec file again. */
export const VEC_RECHECK_DELAY_MS = 10_000;

/**
 * The packages `electron-builder.yml` unpacks by exact name, on every platform.
 * `retrieval-worker-vec-load-unpacked.test.ts` holds this list to that file. The per-platform
 * ones (`sqlite-vec-*`, `sherpa-onnx-*`) differ per build, so only sqlite-vec's own is
 * counted, by the folder its path names.
 */
export const UNPACKED_PACKAGES = [
  'node-pty',
  'koffi',
  '@huggingface/transformers',
  'onnxruntime-node',
  'onnxruntime-web',
  'onnxruntime-common',
  'sharp',
  // A scope folder: sharp's own binaries.
  '@img',
  'detect-libc',
  'semver',
  'better-sqlite3',
  'libheif-js',
] as const;

/** Whether a path runs through a packaged app's unpacked folder. A dev build's never does. */
export function isUnpackedPath(filePath: string): boolean {
  return filePath.split(/[\\/]/).includes('app.asar.unpacked');
}

/**
 * How many of those packages have no folder, sqlite-vec's own included, as a bucket.
 * `vecLoadablePath` is `<node_modules>/<platform package>/<file>`. No name or path is returned.
 */
export function unpackedMissingBucket(vecLoadablePath: string): UnpackedMissingBucket {
  const vecPackageDirectory = path.dirname(vecLoadablePath);
  const nodeModules = path.dirname(vecPackageDirectory);
  const directories = [vecPackageDirectory, ...UNPACKED_PACKAGES.map((name) => path.join(nodeModules, name))];
  const missing = directories.filter((directory) => !fs.existsSync(directory)).length;
  if (missing === 0) return '0';
  if (missing === 1) return '1';
  return missing < 5 ? '2-4' : '>=5';
}
