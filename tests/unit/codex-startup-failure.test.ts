/**
 * Codex's startup-failure notice (`describeStartupFailure`).
 *
 * Codex runs under a shell that outlives it, so a Codex that exits at launch is
 * found by the agent-absence sweep, and the sweep's notice comes only from this
 * method. Without it the card went quiet, and the launch report never read the
 * output, so a user's own broken config reached Sentry as a death at start
 * (measured on 0.171.0 in a preview, task #1182). The fixture is that run's ring.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';
import { classifyLaunchOutput } from '../../src/main/pty/launch-output-class';

const refusedRing = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.171.0-project-config-refused.txt'), 'utf-8');
/** `codex resume <id>` of a conversation that does not exist, in a PTY on 0.171.0: exit 1 after 1.9 s. */
const resumeMissRing = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.171.0-resume-missing.txt'), 'utf-8');
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
/**
 * The same two resumes on codex-cli 0.174.0, captured with scripts/capture-codex-pty.js: a
 * conversation that does not exist (exit 1 after 1.4 s, the sentence 0.171.0 printed), and one
 * whose rollout was emptied (exit 1 after 1.5 s, the new `thread/read failed` error of
 * openai/codex#64014, where 0.171.0 printed the resume miss).
 */
const resumeMissRing174 = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-resume-missing.txt'), 'utf-8');
const resumeUnreadableRing174 = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-resume-unreadable.txt'), 'utf-8');
const CAPTURED_174_ID = '00000000-0000-4000-8000-000000000174';

describe('Codex describeStartupFailure', () => {
  const adapter = new CodexAdapter();

  it('names a project config Codex refused, with where its parser stopped', () => {
    expect(adapter.describeStartupFailure(refusedRing, 0)).toBe(
      'Codex could not read this project\'s .codex/config.toml (TOML parse error at line 1, column 6). Fix the file, then start the task again.',
    );
  });

  it('still names it when the terminal wrapped the position off the line', () => {
    const wrapped = 'PS C:\\repo> codex\r\nError: Error parsing project config file C:\\Users\\dev\\repo\\.codex\\conf\r\nig.toml: TOML parse error at line 1, column 6\r\nPS C:\\repo> ';
    expect(adapter.describeStartupFailure(wrapped, 0)).toBe(
      'Codex could not read this project\'s .codex/config.toml. Fix the file, then start the task again.',
    );
  });

  it('names a login Codex can no longer refresh, in its own words', () => {
    const sentence = 'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.';
    expect(adapter.describeStartupFailure(`PS C:\\repo> codex\r\n${sentence}\r\nPS C:\\repo> `, 1)).toBe(`Codex needs a new sign-in. ${sentence}`);
  });

  it('names a resume of a conversation Codex has no record of', () => {
    expect(adapter.describeStartupFailure(resumeMissRing, 1)).toBe(
      'Codex found no conversation to resume (session 00000000). Its history was cleaned up or moved. Move the task to To Do and back to start fresh.',
    );
  });

  it('names a resume of a conversation 0.174.0 found and could not read', () => {
    expect(adapter.describeStartupFailure(resumeUnreadableRing174, 1)).toBe(
      'Codex could not read this conversation\'s saved history. Move the task to To Do and back to start fresh.',
    );
  });

  it('names nothing for a normal end, or a failure Codex did not word', () => {
    expect(adapter.describeStartupFailure('PS C:\\repo> codex\r\nGoodbye!\r\nPS C:\\repo> ', 0)).toBeNull();
    expect(adapter.describeStartupFailure('PS C:\\repo> codex\r\nError loading config.toml: invalid type\r\nPS C:\\repo> ', 1)).toBeNull();
  });
});

// Sentry DESKTOP-4C: a Codex 0.172.0 drew output, then ran no hook for minutes. Each
// screen it can wait on before its first turn is named, so a late id's `output_class`
// says which. The text is the `rust-v0.172.0` source's, drawn the way a TUI places a
// row: a cursor move to each row, the words cut where the row wraps.
describe('Codex namesStartupScreen', () => {
  const adapter = new CodexAdapter();
  /** Rows as a TUI draws them: each one a move to its row and column, no newline. */
  const drawn = (rows: readonly string[]): string => `\x1b[?1049h${rows.map((row, index) => `\x1b[${index + 2};3H${row}`).join('')}`;

  it('names the folder trust prompt, wrapped across rows', () => {
    const screen = drawn([
      'Folder access',
      'C:\\Users\\dev\\repo',
      'Trust this folder? Codex can read, edit, and run files',
      'here, subject to your permission settings.',
      '› 1. Trust and continue',
      '  2. Quit',
    ]);
    expect(adapter.namesStartupScreen(screen)).toBe('trust_prompt');
    expect(classifyLaunchOutput(screen, adapter, null)).toBe('startup_screen');
  });

  it('names the hooks review', () => {
    const screen = drawn([
      'Hooks need review',
      '2 hooks are new or changed.',
      'Hooks can run outside the sandbox after you trust them.',
      '› 1. Review hooks',
      '  2. Trust all and continue',
      '  3. Continue without trusting (hooks won\'t run)',
    ]);
    expect(adapter.namesStartupScreen(screen)).toBe('hooks_review');
  });

  it('names the model migration notice, by its heading and its fixed footer', () => {
    const screen = drawn([
      'Codex just got an upgrade. Introducing GPT New.',
      'We recommend switching from gpt-old to gpt-new.',
      '› 1. Try new model',
      '  2. Use existing model',
      'enter/esc confirm · ctrl + c quit',
    ]);
    expect(adapter.namesStartupScreen(screen)).toBe('model_migration');
  });

  // tests/fixtures/codex-startup-screens.json is Codex's own published insta snapshots of
  // these screens at rust-v0.172.0, not a capture: no 0.172.0 run here drew them. It keeps
  // the matcher honest against the real wording, which the hand-written rows above cannot.
  const publishedScreens = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-startup-screens.json'), 'utf-8')) as {
    screens: Array<{ screen: string; lines: string[] }>;
  };

  it('holds a published snapshot for each of the three screens', () => {
    expect(publishedScreens.screens.map((entry) => entry.screen).sort()).toEqual(['hooks_review', 'model_migration', 'trust_prompt']);
  });

  for (const published of publishedScreens.screens) {
    it(`names the published ${published.screen} snapshot, joined with CRLF and drawn row by row`, () => {
      expect(adapter.namesStartupScreen(published.lines.join('\r\n'))).toBe(published.screen);
      expect(adapter.namesStartupScreen(drawn(published.lines))).toBe(published.screen);
    });
  }

  it('names nothing for the working composer, or a prompt that quotes a title', () => {
    expect(adapter.namesStartupScreen(drawn(['› Reply with the single word ok.', 'gpt-6-luna · 100% left']))).toBeNull();
    expect(adapter.namesStartupScreen(drawn(['› why does Codex ask "Trust this folder? Codex can read, edit, and run files here"']))).toBeNull();
    expect(adapter.namesStartupScreen(drawn(['› what does "Codex just got an upgrade. Introducing GPT New." mean?', 'gpt-6-luna · 100% left']))).toBeNull();
  });

  // Codex 0.171.0 and later also writes a status record for a dialog while it is open, and
  // clears it when the dialog closes. The two rings are 0.174.0's hooks review on Windows
  // (scripts/capture-codex-pty.js): left open, and skipped with Esc.
  describe('by the dialog\'s own status record', () => {
    const hooksReviewRing = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-status-hooks-review.txt'), 'utf-8');
    const hooksReviewSkippedRing = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-status-hooks-review-skipped.txt'), 'utf-8');
    const record = (body: string): string => `\x1b]7501;${body}\x1b\\`;

    it('names the captured hooks review while its record is open', () => {
      expect(adapter.namesStartupScreen(hooksReviewRing)).toBe('hooks_review');
      expect(classifyLaunchOutput(hooksReviewRing, adapter, null)).toBe('startup_screen');
    });

    // The capture's heading reads "Hooks eed review", one letter skipped by a cursor move.
    // The record is what still names the screen.
    it('names it where the screen\'s own words no longer match', () => {
      const withoutRecords = hooksReviewRing.replace(/\x1b\]7501;[^\x1b]*\x1b\\/g, '');
      expect(withoutRecords).not.toBe(hooksReviewRing);
      expect(adapter.namesStartupScreen(withoutRecords)).toBeNull();
    });

    it('names nothing once the record was cleared and the composer drew', () => {
      expect(adapter.namesStartupScreen(hooksReviewSkippedRing)).toBeNull();
    });

    it('names the folder trust prompt by its record', () => {
      expect(adapter.namesStartupScreen(record('state=blocked:app=codex:kind=permission:id=startup/trust'))).toBe('trust_prompt');
    });

    it('reads the newest open dialog, and a cleared one falls back to the words on screen', () => {
      const trustThenHooks = `${record('state=blocked:app=codex:kind=permission:id=startup/trust')}${record('state=clear:id=startup/trust')}${record('state=blocked:app=codex:kind=permission:id=startup/hooks')}`;
      expect(adapter.namesStartupScreen(trustThenHooks)).toBe('hooks_review');
      const clearedThenMigration = `${trustThenHooks}${record('state=clear:id=startup/hooks')}${drawn(['Codex just got an upgrade. Introducing GPT New.', '› 1. Try new model', 'enter/esc confirm · ctrl + c quit'])}`;
      expect(adapter.namesStartupScreen(clearedThenMigration)).toBe('model_migration');
    });

    it('does not take the session\'s own record, or the update dialog\'s, for a startup screen', () => {
      expect(adapter.namesStartupScreen(record('state=blocked:app=codex:kind=permission'))).toBeNull();
      expect(adapter.namesStartupScreen(record('state=blocked:app=codex:kind=question:id=startup/update'))).toBeNull();
    });
  });

  // Only a screen Kangentic does not try to stop explains a late id: a folder trust
  // screen, or a hooks review while Kangentic's own hook trust did not take, means a
  // trust write of ours failed.
  it('says the model migration notice waits on the user whatever the hook trust', () => {
    expect(adapter.startupScreenWaitsOnUser('model_migration', { hookTrust: null })).toBe(true);
    expect(adapter.startupScreenWaitsOnUser('model_migration', { hookTrust: 'not_confirmed' })).toBe(true);
    expect(adapter.startupScreenWaitsOnUser('trust_prompt', { hookTrust: 'confirmed' })).toBe(false);
  });

  // Sentry DESKTOP-4C on 0.73.1: Codex confirmed it trusts Kangentic's hooks, so the
  // review listed only the user's own hooks, which the user answered.
  it('says hooks review waits on the user only once Codex confirmed it trusts Kangentic hooks', () => {
    expect(adapter.startupScreenWaitsOnUser('hooks_review', { hookTrust: 'confirmed' })).toBe(true);
    for (const hookTrust of ['not_confirmed', 'read_failed', 'unread', 'stale', 'setup_failed', 'no_hooks', null] as const) {
      expect(adapter.startupScreenWaitsOnUser('hooks_review', { hookTrust })).toBe(false);
    }
  });
});

describe('Codex namesMissingConversation', () => {
  const adapter = new CodexAdapter();

  it('reads the refusal for the id it was told to resume, through the cursor escape inside it', () => {
    expect(adapter.namesMissingConversation(resumeMissRing, MISSING_ID)).toBe(true);
    expect(classifyLaunchOutput(resumeMissRing, adapter, MISSING_ID)).toBe('conversation_missing');
  });

  it('reads the refusal 0.174.0 prints, which has no escape inside it', () => {
    expect(adapter.namesMissingConversation(resumeMissRing174, CAPTURED_174_ID)).toBe(true);
    expect(classifyLaunchOutput(resumeMissRing174, adapter, CAPTURED_174_ID)).toBe('conversation_missing');
  });

  // The rollout is there and may hold turns, so the lineage must not start fresh on it.
  it('does not read a rollout 0.174.0 could not read as a missing conversation', () => {
    expect(adapter.namesMissingConversation(resumeUnreadableRing174, CAPTURED_174_ID)).toBe(false);
    expect(classifyLaunchOutput(resumeUnreadableRing174, adapter, CAPTURED_174_ID)).toBe('other');
  });

  it('reads it when a narrow terminal wrapped the advice off the line', () => {
    const wrapped = `PS C:\\repo> codex resume ${MISSING_ID}\r\nERROR: No saved session found with ID ${MISSING_ID}. Run \`codex resume\` without an ID to\r\n choose from existing sessions.\r\nPS C:\\repo> `;
    expect(adapter.namesMissingConversation(wrapped, MISSING_ID)).toBe(true);
  });

  it('does not read another conversation\'s refusal, or the sentence quoted in a prompt', () => {
    expect(adapter.namesMissingConversation(resumeMissRing, '11111111-1111-4111-8111-111111111111')).toBe(false);
    const quoted = `PS C:\\repo> codex "why does it say ERROR: No saved session found with ID ${MISSING_ID}."\r\nPS C:\\repo> `;
    expect(adapter.namesMissingConversation(quoted, MISSING_ID)).toBe(false);
  });
});
