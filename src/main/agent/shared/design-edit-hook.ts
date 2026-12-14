import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toForwardSlash } from '../../shared/paths';
import type { AgentAdapter } from '../agent-adapter';
import { cliPathForTarget, type CliPlace } from './cli-target';
import { DESIGN_EDIT_SAVE_TOOL, encodeHookSpec, quoteBridgePath, type HookShell } from './hook-utils';
import type { BrowserPolicyReplyValue } from './browser-policy-hook';

/**
 * The contract between an adapter and the design edit hook
 * (`src/main/agent/design-edit-bridge.js`), #1370 [63].
 *
 * A Design agent only draws, so its file-changing tools may write in its drawing
 * folder and the machine's temp folder, where agents keep scratch files, and
 * nowhere else. The hook is registered only for a Design agent
 * (`CommandOptions.editFolders`): a task's own agent that draws is never held.
 * It watches the adapter's `fileChangeTools`, so a shell command gets past it.
 */

export interface DesignEditHookSpec {
  /** The stdin field naming the tool about to run. */
  toolField: string;
  /** The stdin field holding the tool's arguments. */
  inputField: string;
  /** The stdin field naming the folder a relative path is in. */
  cwdField: string;
  /** Each watched tool, and the argument that names its file. */
  tools: Record<string, string>;
  /** The folders it may write in, as the CLI sees them. */
  folders: string[];
  /** How the CLI writes paths. */
  pathStyle: 'win32' | 'posix';
  /** What the hook prints to refuse. */
  reply: BrowserPolicyReplyValue;
}

/** What a refused call is told, inside the CLI's reply envelope. */
export function designEditDenyText(drawingFolder: string): string {
  return `You only draw. Write the drawing in ${drawingFolder}, then save it with ${DESIGN_EDIT_SAVE_TOOL}.`;
}

/** This machine's temp folders, each with every name a CLI may know it by. */
function localTempFolders(): string[][] {
  const folders = [os.tmpdir()];
  if (process.platform !== 'win32') folders.push('/tmp');
  // macOS links its temp folders into /private, and Windows may name the user's by its short name.
  return folders.map((folder) => {
    try {
      return [...new Set([folder, fs.realpathSync.native(folder)])];
    } catch {
      // report-ok: a temp folder that is missing holds no scratch files, and its plain name stays listed.
      return [folder];
    }
  });
}

function isUnder(folder: string, child: string): boolean {
  const relative = path.relative(folder, child);
  // A name that only starts with two dots (`..cache`) is inside the folder.
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The hook's spec for a Design agent, given the folders it draws in (this
 * machine's form), the adapter's file-changing tools and its refusal. `place`
 * is where the CLI runs when that is a WSL distro or an SSH host, whose own
 * paths the spec then names.
 */
export function designEditSpec(input: {
  editFolders: readonly string[];
  fileChangeTools: NonNullable<AgentAdapter['fileChangeTools']>;
  place: CliPlace | null;
  reply: (reason: string) => BrowserPolicyReplyValue;
}): DesignEditHookSpec {
  const { editFolders, place } = input;
  const drawingFolders = editFolders.map((folder) => cliPathForTarget(folder, place));
  // A project kept inside the temp folder would otherwise be open to every edit. The hook
  // compares names, so a temp folder holding the drawings goes by all its names.
  const tempFolders = place
    ? ['/tmp'].filter((temp) => !drawingFolders.some((folder) => folder.startsWith(`${temp}/`)))
    : [...new Set(localTempFolders()
      .filter((names) => !names.some((temp) => editFolders.some((folder) => isUnder(temp, folder))))
      .flat()
      .map(toForwardSlash))];
  return {
    toolField: 'tool_name',
    inputField: 'tool_input',
    cwdField: 'cwd',
    tools: Object.fromEntries(input.fileChangeTools.map(({ tool, pathField }) => [tool, pathField])),
    folders: [...drawingFolders, ...tempFolders],
    pathStyle: !place && process.platform === 'win32' ? 'win32' : 'posix',
    reply: input.reply(designEditDenyText(drawingFolders[0])),
  };
}

/** A hook matcher for the watched tools. Claude reads names joined by `|` as an exact list, and Droid as a pattern. */
export function designEditMatcher(spec: Pick<DesignEditHookSpec, 'tools'>): string {
  return Object.keys(spec.tools).join('|');
}

/** Build the hook command: `node "<bridge>" <base64 spec>`, quoted for the adapter's declared shell. */
export function buildDesignEditCommand(windowsShell: HookShell, bridgePath: string, spec: DesignEditHookSpec): string {
  return `node ${quoteBridgePath(bridgePath, windowsShell)} ${encodeHookSpec(spec)}`;
}
