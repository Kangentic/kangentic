#!/usr/bin/env node
/**
 * PreToolUse hook -- blocks chained/piped Bash commands.
 *
 * Reads hook context JSON from stdin. If the tool is Bash and the command
 * contains forbidden shell operators outside of quoted strings, emits a
 * deny decision to stdout. Otherwise exits silently (implicit allow).
 */

const FORBIDDEN = ['&&', '||', ' | ', '; ', '2>/dev/null', '2>&1'];

/**
 * Command substitution runs a second command, so it breaks the one-command
 * rule wherever bash expands it: unquoted AND inside double quotes. Only
 * single quotes make it literal. Checking it outside quotes alone let
 * `node -e "... \`npm start\` ..."` through, and bash ran the backticked text
 * as commands, which started a real dev server.
 */
const FORBIDDEN_UNLESS_SINGLE_QUOTED = ['`', '$('];

/**
 * Claude Code saves a long tool result under `~/.claude/projects/`, which it
 * protects. It takes a `sed` with a pattern for an edit there and asks the
 * user, and no allow rule in settings.json stops that: the protected-path
 * check runs before the rules. Read and Grep open the same file unasked. The
 * reader can stand behind `env`, variables it sets (`LC_ALL=C sed`), or a path.
 */
const SAVED_TOOL_RESULT = /[\\/]projects[\\/].+[\\/]tool-results[\\/]/;
const TEXT_READER = /^\s*(?:(?:env|command|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"'])*)\s+)*(?:[^\s"']*\/)?(?:sed|awk|cat|head|tail|less|more|grep|rg)(?:\.exe)?\s/;

/**
 * Walk `str` char-by-char, tracking single/double quote state and backslash
 * escapes. Returns the first pattern from `outsideQuotes` found outside any
 * quotes, or from `unlessSingleQuoted` found anywhere but single quotes, or
 * null.
 */
function findForbidden(str, outsideQuotes, unlessSingleQuoted) {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];

    // A backslash makes the next character literal, except inside single
    // quotes, where bash treats the backslash itself as literal.
    if (ch === '\\' && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (inSingle) continue;

    for (const pat of unlessSingleQuoted) {
      if (str.startsWith(pat, i)) {
        return pat;
      }
    }

    if (inDouble) continue;

    for (const pat of outsideQuotes) {
      if (str.startsWith(pat, i)) {
        return pat;
      }
    }
  }
  return null;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    return; // malformed JSON -- allow
  }

  if (data.tool_name !== 'Bash') return;

  const command = data.tool_input && data.tool_input.command;
  if (typeof command !== 'string') return;

  const reason = denyReason(command);
  if (!reason) return;

  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(JSON.stringify(output));
});

/** Why `command` may not run, or null when it may. */
function denyReason(command) {
  const found = findForbidden(command, FORBIDDEN, FORBIDDEN_UNLESS_SINGLE_QUOTED);
  if (found) {
    const label = found.trim() || found;
    return FORBIDDEN_UNLESS_SINGLE_QUOTED.includes(found)
      ? `Command substitution (${label}) runs a second command, even inside double quotes. ` +
        'Write the text to a file and pass the file (node <script>, git commit -F <file>), ' +
        'or use single quotes if the text must stay literal.'
      : `Single-command Bash calls only. Found: ${label}. ` +
        'Use separate Bash calls or dedicated tools (Read, Grep, Glob).';
  }
  if (TEXT_READER.test(command) && SAVED_TOOL_RESULT.test(command)) {
    return 'A saved tool result is read with Read (offset / limit) or Grep. ' +
      'A shell command on it asks the user for permission every time.';
  }
  return null;
}
