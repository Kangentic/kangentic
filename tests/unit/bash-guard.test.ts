import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../scripts/bash-guard.js');

interface DenyOutput {
  hookSpecificOutput: {
    hookEventName: string;
    permissionDecision: string;
    permissionDecisionReason: string;
  };
}

function runGuard(command: string): DenyOutput | null {
  const stdin = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command },
  });
  const result = execFileSync(process.execPath, [SCRIPT], {
    input: stdin,
    timeout: 5000,
    encoding: 'utf-8',
  });
  return result.trim() ? JSON.parse(result.trim()) : null;
}

function runGuardRaw(stdin: string): DenyOutput | null {
  const result = execFileSync(process.execPath, [SCRIPT], {
    input: stdin,
    timeout: 5000,
    encoding: 'utf-8',
  });
  return result.trim() ? JSON.parse(result.trim()) : null;
}

describe('bash-guard', () => {
  describe('blocks forbidden operators', () => {
    it('blocks &&', () => {
      const result = runGuard('cd /path && git push');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(result!.hookSpecificOutput.permissionDecisionReason).toContain('&&');
    });

    it('blocks ||', () => {
      const result = runGuard('cmd1 || cmd2');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('blocks | (space-padded pipe)', () => {
      const result = runGuard('git log | head');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('blocks ; (semicolon+space)', () => {
      const result = runGuard('cmd1; cmd2');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('blocks 2>/dev/null', () => {
      const result = runGuard('cmd 2>/dev/null');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('blocks 2>&1', () => {
      const result = runGuard('cmd 2>&1');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
    });
  });

  describe('blocks command substitution wherever bash expands it', () => {
    // Bash expands backticks and $( ) inside DOUBLE quotes. A node -e string
    // holding Markdown backticks once slipped past the old outside-quotes-only
    // check, and bash ran the backticked text, starting a real dev server.
    it('blocks backticks inside double quotes', () => {
      const result = runGuard('node -e "console.log(`npm start`)"');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(result!.hookSpecificOutput.permissionDecisionReason).toContain('Command substitution');
    });

    it('blocks $( ) inside double quotes', () => {
      const result = runGuard('git commit -m "$(cat notes.txt)"');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('blocks unquoted $( ) and backticks', () => {
      expect(runGuard('git log $(git rev-parse HEAD)')).not.toBeNull();
      expect(runGuard('echo `whoami`')).not.toBeNull();
    });

    it('allows both inside single quotes, where bash keeps them literal', () => {
      expect(runGuard("node -e 'console.log(`literal`)'")).toBeNull();
      expect(runGuard("grep '$(' file.txt")).toBeNull();
    });

    it('allows an escaped backtick or dollar inside double quotes', () => {
      expect(runGuard('echo "price \\$(5) and \\`tick\\`"')).toBeNull();
    });

    it('tracks an escaped double quote, so an operator after it still counts as quoted', () => {
      expect(runGuard('echo "say \\"a && b\\" twice"')).toBeNull();
    });
  });

  // Claude Code saves a long tool result under `~/.claude/projects/` and reads a regex `sed` on it as
  // an edit of a protected path, which no allow rule covers, so the user is asked every time.
  describe('sends a text reader on a saved tool result to Read and Grep', () => {
    const SAVED = 'C:\\Users\\dev\\.claude\\projects\\C--repo\\5823729c\\tool-results\\b1.txt';
    const SAVED_IN_ACCOUNT = 'C:\\Users\\dev\\AppData\\Roaming\\kangentic\\accounts\\claude\\2\\projects\\C--repo\\5823729c\\tool-results\\b1.txt';
    const SAVED_POSIX = '/home/dev/.claude/projects/-repo/5823729c/tool-results/b1.txt';

    it.each([
      `sed -n '/^Stack/,/^Tags/p' "${SAVED}"`,
      `sed -n 1,40p "${SAVED_IN_ACCOUNT}"`,
      `awk 'NR > 3' ${SAVED_POSIX}`,
      `cat ${SAVED_POSIX}`,
      `  head -n 20 ${SAVED_POSIX}`,
      `grep -n Tags ${SAVED_POSIX}`,
      `env LC_ALL=C.UTF-8 sed -n "138,139p" ${SAVED_POSIX}`,
      `LC_ALL="C" LANG=C sed -n 1,40p ${SAVED_POSIX}`,
      `/usr/bin/sed -n 1,40p ${SAVED_POSIX}`,
    ])('blocks %s', (command) => {
      const result = runGuard(command);
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(result!.hookSpecificOutput.permissionDecisionReason).toContain('Read');
    });

    it('allows a program that takes the saved result as its input', () => {
      expect(runGuard(`node parse.js "${SAVED}"`)).toBeNull();
      expect(runGuard(`env MODE=sed node parse.js "${SAVED}"`)).toBeNull();
    });

    it('allows a text reader on any other file', () => {
      expect(runGuard("sed -n '/a/,/b/p' src/main/index.ts")).toBeNull();
      expect(runGuard('grep -rn tool-results src')).toBeNull();
      expect(runGuard('cat docs/projects/tool-results.md')).toBeNull();
    });
  });

  describe('allows safe commands', () => {
    it('allows single commands', () => {
      expect(runGuard('git status')).toBeNull();
      expect(runGuard('npm run build')).toBeNull();
      expect(runGuard('git -C /path push')).toBeNull();
    });

    it('allows operators inside double quotes', () => {
      expect(runGuard('echo "foo && bar"')).toBeNull();
    });

    it('allows operators inside single quotes', () => {
      expect(runGuard("echo 'foo | bar'")).toBeNull();
    });

    it('allows pipe in grep regex (no space-padded pipe)', () => {
      expect(runGuard('grep "a|b" file.txt')).toBeNull();
    });
  });

  describe('edge cases', () => {
    it('ignores non-Bash tools', () => {
      const stdin = JSON.stringify({
        tool_name: 'Read',
        tool_input: { file_path: 'src/main.ts' },
      });
      expect(runGuardRaw(stdin)).toBeNull();
    });

    it('handles malformed JSON (empty stdin)', () => {
      expect(runGuardRaw('')).toBeNull();
    });

    it('handles missing command field', () => {
      const stdin = JSON.stringify({
        tool_name: 'Bash',
        tool_input: {},
      });
      expect(runGuardRaw(stdin)).toBeNull();
    });
  });

  describe('deny response structure', () => {
    it('has correct hookSpecificOutput shape', () => {
      const result = runGuard('cd /path && git push');
      expect(result).not.toBeNull();
      expect(result!.hookSpecificOutput).toBeDefined();
      expect(result!.hookSpecificOutput.hookEventName).toBe('PreToolUse');
      expect(result!.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(typeof result!.hookSpecificOutput.permissionDecisionReason).toBe('string');
    });
  });
});
