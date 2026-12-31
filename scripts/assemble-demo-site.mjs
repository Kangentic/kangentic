#!/usr/bin/env node
/**
 * Turns a shot, tested web build into the site GitHub Pages serves: the poster set goes under
 * posters/ with its hash in its name, scenes.json gains the revision and the set's address, and the
 * two board stills every README loads are copied out of the same set.
 *
 * deploy-demo.yml's assemble job runs it from the WORKFLOW's commit over files the ref built, so a
 * demo branch cut from a release older than this script ships the same way. Nothing the ref wrote is
 * run here. Node built-ins only, since the job installs nothing.
 *
 *   VERSION=0.76.0 REVISION=1 node scripts/assemble-demo-site.mjs <dist>
 *
 * <dist> holds demo/ (the build), demo-posters/ (the shots) and demo-posters-<version>.zip.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { posterSiteFile, stampScenes } from './lib/demo-refresh.mjs';
import { isEntrypoint } from './lib/is-entrypoint.mjs';

/** The README's dark image is the board in rust, its light one the board in clay. */
const README_STILLS = [
  { shot: 'board.rust.frame.png', served: 'board-dark.png' },
  { shot: 'board.clay.frame.png', served: 'board-light.png' },
];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * @param {{ distDir: string, version: string, revision: number }} options
 * @returns {{ revision: number, posters: { file: string, sha256: string, bytes: number } }}
 */
export function assembleDemoSite({ distDir, version, revision }) {
  const siteDir = path.join(distDir, 'demo');
  const scenesPath = path.join(siteDir, 'scenes.json');
  const scenesJson = JSON.parse(fs.readFileSync(scenesPath, 'utf8'));
  if (scenesJson.version !== version) {
    throw new Error(`the build is version ${scenesJson.version}, and this deploy is for ${version}`);
  }

  // Everything is read and checked before anything is written.
  const zip = fs.readFileSync(path.join(distDir, `demo-posters-${version}.zip`));
  const stills = README_STILLS.map(({ shot, served }) => {
    const bytes = fs.readFileSync(path.join(distDir, 'demo-posters', 'scenes', shot));
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new Error(`${shot} is not a PNG, so the README's ${served} would not load`);
    if (!zip.includes(bytes)) throw new Error(`${shot} is not the still in demo-posters-${version}.zip, so the README and the poster set would show two shoots`);
    return { served, bytes };
  });
  const sha256 = createHash('sha256').update(zip).digest('hex');
  const posters = { file: posterSiteFile(version, revision, sha256), sha256, bytes: zip.length };
  const stamped = stampScenes(scenesJson, { revision, posters });

  const zipPath = path.join(siteDir, ...posters.file.split('/'));
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, zip);
  const readmeDir = path.join(siteDir, 'readme');
  fs.mkdirSync(readmeDir, { recursive: true });
  for (const { served, bytes } of stills) fs.writeFileSync(path.join(readmeDir, served), bytes);
  fs.writeFileSync(scenesPath, `${JSON.stringify(stamped, null, 2)}\n`);
  return { revision, posters };
}

function main() {
  const { VERSION: version = '', REVISION: revisionText = '' } = process.env;
  const [distDir] = process.argv.slice(2);
  try {
    if (!distDir) throw new Error('usage: VERSION=<x.y.z> REVISION=<N> node scripts/assemble-demo-site.mjs <dist>');
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`VERSION is '${version}', not x.y.z`);
    if (!/^\d+$/.test(revisionText)) throw new Error(`REVISION is '${revisionText}', not a whole number`);
    const { posters } = assembleDemoSite({ distDir, version, revision: Number(revisionText) });
    console.log(`[assemble-demo-site] ${version} r${revisionText}: ${posters.file}, ${posters.bytes} bytes, sha256 ${posters.sha256}.`);
    console.log(`[assemble-demo-site] README images from the same set: ${README_STILLS.map(({ served }) => `readme/${served}`).join(', ')}.`);
  } catch (error) {
    console.log(`::error::The demo site was not assembled: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (isEntrypoint(import.meta.url)) main();
