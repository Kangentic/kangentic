/**
 * loadDemoArtifactPictures is the build's gate on the pictures Copy image puts on a visitor's
 * clipboard. Each refusal below is a malformed picture set the build must stop on. Without these
 * cases a capture from before Copy had pictures, a stray file, or a board with no picture would
 * ship, and a visitor's Copy would hand over nothing or another save's board.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadDemoArtifactPictures, type DemoArtifact } from '../captures/helpers/demo-artifacts';
import type { LocalArtifact } from '../../src/shared/types';

const ARTIFACT_ID = 'abcdefghijkl';

/** A recorded artifact with one version whose canvas.json lists `boards` boards (or carries `canvasJson` as is). */
function recordedArtifact(options: { boards?: number; canvasJson?: string; omitCanvas?: boolean } = {}): Record<string, DemoArtifact> {
  const canvasJson = options.canvasJson ?? JSON.stringify({ boards: Array.from({ length: options.boards ?? 1 }, () => ({})) });
  const files = options.omitCanvas ? [] : [{ relativePath: 'canvas.json', bytes: Buffer.from(canvasJson) }];
  const artifact = { id: ARTIFACT_ID, versions: [{ number: 1 }] } as unknown as LocalArtifact;
  return { [ARTIFACT_ID]: { artifact, folders: { v1: files } } };
}

describe('loadDemoArtifactPictures', () => {
  let root: string;
  let picturesDir: string;
  let stillsDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-pictures-'));
    picturesDir = path.join(root, 'pictures');
    stillsDir = path.join(root, 'stills');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writePicture(artifactId: string, name: string): void {
    fs.mkdirSync(path.join(picturesDir, artifactId), { recursive: true });
    fs.writeFileSync(path.join(picturesDir, artifactId, name), Buffer.from('\x89PNG'));
  }

  it('returns no pictures when there is no pictures folder and no stills', () => {
    expect(loadDemoArtifactPictures(recordedArtifact(), picturesDir, stillsDir)).toEqual({});
  });

  it('keys each board of each version as id:version:board', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    writePicture(ARTIFACT_ID, 'v1-1.png');
    const pictures = loadDemoArtifactPictures(recordedArtifact({ boards: 2 }), picturesDir, stillsDir);
    expect(Object.keys(pictures).sort()).toEqual([`${ARTIFACT_ID}:1:0`, `${ARTIFACT_ID}:1:1`]);
  });

  it('ignores folder metadata that a file manager leaves beside the pictures', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    writePicture(ARTIFACT_ID, '.DS_Store');
    expect(Object.keys(loadDemoArtifactPictures(recordedArtifact(), picturesDir, stillsDir))).toEqual([`${ARTIFACT_ID}:1:0`]);
  });

  it('refuses an artifact that has stills but no board pictures', () => {
    fs.mkdirSync(path.join(stillsDir, ARTIFACT_ID), { recursive: true });
    expect(() => loadDemoArtifactPictures(recordedArtifact(), picturesDir, stillsDir)).toThrow(`${ARTIFACT_ID} has stills but no board pictures for Copy image`);
  });

  it('refuses pictures for an artifact nothing recorded', () => {
    writePicture('mnopqrstuvwx', 'v1-0.png');
    expect(() => loadDemoArtifactPictures(recordedArtifact(), picturesDir, stillsDir)).toThrow('holds pictures for an artifact nothing recorded');
  });

  it('refuses a picture of a board the version does not list', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    writePicture(ARTIFACT_ID, 'v1-1.png');
    expect(() => loadDemoArtifactPictures(recordedArtifact({ boards: 1 }), picturesDir, stillsDir)).toThrow('is a picture of a board abcdefghijkl does not list');
  });

  it('refuses a file that is not named like a picture', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    writePicture(ARTIFACT_ID, 'notes.txt');
    expect(() => loadDemoArtifactPictures(recordedArtifact(), picturesDir, stillsDir)).toThrow('is a picture of a board abcdefghijkl does not list');
  });

  it('refuses a listed board with no picture', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    expect(() => loadDemoArtifactPictures(recordedArtifact({ boards: 2 }), picturesDir, stillsDir)).toThrow('abcdefghijkl has board pictures but none for v1-1');
  });

  it('refuses a version whose canvas.json is missing', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    expect(() => loadDemoArtifactPictures(recordedArtifact({ omitCanvas: true }), picturesDir, stillsDir)).toThrow(`${ARTIFACT_ID} v1 has no canvas.json`);
  });

  it('refuses a canvas.json that lists no boards', () => {
    writePicture(ARTIFACT_ID, 'v1-0.png');
    expect(() => loadDemoArtifactPictures(recordedArtifact({ boards: 0 }), picturesDir, stillsDir)).toThrow("v1's canvas.json lists no boards");
    expect(() => loadDemoArtifactPictures(recordedArtifact({ canvasJson: '{}' }), picturesDir, stillsDir)).toThrow("v1's canvas.json lists no boards");
  });
});
