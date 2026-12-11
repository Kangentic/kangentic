#!/usr/bin/env node
/**
 * Design Edit Bridge - refuses a Design agent's file edit outside its drawing
 * folder and the machine's temp folder (#1370 [63]).
 *
 * A Design agent only draws. Its prompt says so, and this stops the edit that a
 * note worded as a code change still talks it into. The CLI shows a PreToolUse
 * deny's reason to the model as the tool result, so it reads where to draw.
 *
 * Usage:
 *   node design-edit-bridge.js <spec>
 *
 * <spec>  base64(JSON) from `buildDesignEditCommand`
 *         (`src/main/agent/shared/design-edit-hook.ts`):
 *         {
 *           toolField: string,    stdin field naming the tool
 *           inputField: string,   stdin field holding its arguments
 *           cwdField: string,     stdin field naming the folder a relative path is in
 *           tools: object,        each watched tool, and the argument naming its file
 *           folders: string[],    the folders it may write in
 *           pathStyle: string,    'win32' or 'posix': how the CLI writes paths
 *           reply: object         printed to refuse
 *         }
 *
 * A call to a tool that is not watched, or one whose file is inside a listed
 * folder, prints nothing and runs. Anything else is refused: the CLI only runs
 * this for a watched tool, so a payload it cannot read is one too. A spec it
 * cannot read prints nothing, since it holds the refusal.
 *
 * Main also loads this file, for a CLI in a WSL distro or on an SSH host: there
 * the hook publishes its request to a file (`wsl-hook-transport.ts`) and
 * Kangentic answers it with `designEditReply`. Loading it has no side effect.
 */

const path = require('node:path');

/** A drawing arrives whole in the payload, its pictures inlined, so this is far over the other bridges' limit. */
const MAX_STDIN_CHARACTERS = 64 * 1024 * 1024;

/** True when a resolved path is inside the folder, and is not the folder itself. */
function isInside(style, folder, resolved) {
  const relative = style.relative(folder, resolved);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + style.sep) && !style.isAbsolute(relative);
}

/** Whether the call may run: an unwatched tool, or a file inside a listed folder. */
function mayRun(spec, input) {
  if (input.length > MAX_STDIN_CHARACTERS) return false;
  let context;
  try {
    context = JSON.parse(input);
  } catch {
    return false;
  }
  if (!context || typeof context !== 'object') return false;
  const toolName = context[spec.toolField];
  if (typeof toolName !== 'string') return false;
  if (!Object.prototype.hasOwnProperty.call(spec.tools, toolName)) return true;

  const toolInput = context[spec.inputField];
  const filePath = toolInput && typeof toolInput === 'object' ? toolInput[spec.tools[toolName]] : undefined;
  if (typeof filePath !== 'string' || filePath === '') return false;
  const style = spec.pathStyle === 'win32' ? path.win32 : path.posix;
  const cwd = context[spec.cwdField];
  if (!style.isAbsolute(filePath) && (typeof cwd !== 'string' || !style.isAbsolute(cwd))) return false;
  // Resolved before it is compared, so `..` cannot walk out of the folder. win32 compares in any case.
  const resolved = style.resolve(typeof cwd === 'string' ? cwd : '', filePath);
  return spec.folders.some((folder) => typeof folder === 'string' && folder !== '' && isInside(style, folder, resolved));
}

/**
 * What the hook prints for one tool call, or null to print nothing. Never
 * throws.
 *
 * @param {string | undefined} encodedSpec
 * @param {string} input the hook's stdin as received
 * @returns {string | null}
 */
function designEditReply(encodedSpec, input) {
  let spec;
  try {
    spec = JSON.parse(Buffer.from(encodedSpec, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!spec || typeof spec !== 'object' || !spec.reply) return null;
  try {
    return mayRun(spec, input) ? null : JSON.stringify(spec.reply);
  } catch {
    return JSON.stringify(spec.reply);
  }
}

module.exports = { designEditReply };

if (require.main === module) {
  const [, , encodedSpec] = process.argv;
  const chunks = [];
  let characters = 0;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    // Past the limit it is refused whatever it holds, so the rest is not kept.
    if (characters > MAX_STDIN_CHARACTERS) return;
    chunks.push(chunk);
    characters += chunk.length;
  });
  process.stdin.on('end', () => {
    const reply = designEditReply(encodedSpec, chunks.join(''));
    if (reply !== null) process.stdout.write(reply);
  });
}
