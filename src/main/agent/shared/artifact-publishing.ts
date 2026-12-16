/**
 * How an agent's publish tool puts a local artifact on the web. Kangentic writes every
 * file into a folder the agent runs beside, and the adapter says which calls upload them, so the
 * agent copies nothing and decides nothing. What a host's canvas is made of stays in its adapter.
 */

import type { LocalArtifactPublishedForm } from '../../../shared/types';

/** One file of a publish, by its path in the publish folder. */
export interface PublishFile {
  path: string;
  bytes: Buffer;
}

/**
 * A board as it is drawn, with nothing in it left to run: its styles in one sheet, its markup with
 * every element closed and every attribute quoted, and each picture and font a file beside it.
 */
export interface FlatBoard {
  title: string;
  width: number;
  height: number;
  /** The `<html>` and `<body>` elements' own attributes, in order. */
  rootAttributes: readonly (readonly [name: string, value: string])[];
  bodyAttributes: readonly (readonly [name: string, value: string])[];
  /** The root's computed font size, which every `rem` on the board counts in. */
  rootFontSize: string;
  /** The `background` drawn behind the whole board when it is the body's, which a browser spreads over the page. Null when the root has its own. */
  bodyBackground: string | null;
  /** Neither the root nor the body has a background, so the view draws the board on white. */
  plainWhite: boolean;
  css: string;
  html: string;
  /** What `css` and `html` name, each by the `./<path>` written there. */
  files: readonly PublishFile[];
}

export interface PublishLimits {
  /** The most one file may hold. */
  fileBytes: number;
}

export interface PublishCallsInput {
  form: LocalArtifactPublishedForm;
  /** The publish folder, relative to where the agent runs. */
  folder: string;
  title: string;
  files: readonly { path: string; bytes: number }[];
  /** The page to update in place, with the files it was last given that this publish no longer holds. */
  previous: { url: string; removedFiles: readonly string[] } | null;
}

export interface PublishCalls {
  /** What the agent does, as lines of the message. */
  lines: string[];
  /** How many publish results name the link once every upload is in: for the page updated in place, and for a new one. */
  resultsToUpdate: number;
  resultsToCreate: number;
}

export interface ArtifactPublishing {
  /** The CLI's tool that publishes, which the adapter's hooks report the link of (`extractToolUrls`). */
  tool: string;
  limits: PublishLimits;
  /** A canvas in the host's own format, or null when one of its boards cannot be drawn there. Absent: the host has no canvas. */
  canvasFiles?: (title: string, boards: readonly FlatBoard[]) => PublishFile[] | null;
  calls: (input: PublishCallsInput) => PublishCalls;
}

/** `files` in as few groups as keep each under both limits, in order. A file past the byte limit gets a group of its own. */
export function inUploadGroups<File extends { bytes: number }>(files: readonly File[], maxBytes: number, maxFiles: number): File[][] {
  const groups: File[][] = [];
  let current: File[] = [];
  let currentBytes = 0;
  for (const file of files) {
    if (current.length > 0 && (currentBytes + file.bytes > maxBytes || current.length >= maxFiles)) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(file);
    currentBytes += file.bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}
