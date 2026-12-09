/**
 * Pins each agent adapter's `getSubmissionVerifier` VERDICT for both the
 * 'paste' and 'command-injection' contexts, its escalation tier, whether it
 * can verify a SLASH-prefixed submission, and whether its verifier requires a
 * captured agent session id.
 *
 * This test's value is that `null` is a DECLARED ANSWER, not an omission. A
 * verifier is what authorizes escalation, and escalation restarts the session
 * with the command as an argv prompt - which destroys live work. So an adapter
 * only earns a non-null command-injection verifier once its history has been
 * MEASURED to flush on submit rather than at turn-end
 * (`scripts/measure-injection-flush.mjs`; numbers in `docs/architecture/automations/command-injection-measurements.md`).
 *
 * `escalates` is the SECOND gate, and it is deliberately stricter than the
 * first. A measurement says the CLI writes the record fast enough; it says
 * nothing about whether THIS adapter's resolver finds THAT record. Both
 * questions have to be answered live before a false negative is unlikely
 * enough to hand it a restart. See the tier table in docs/architecture/automations/command-injection-support-matrix.md.
 *
 * `verifiesSlashSubmission` and `requiresAgentSessionId` pin the two other
 * declared capabilities that `prepareInjectionPlan`
 * (`src/main/transition-engine/injection-plan.ts`) reads directly off the
 * adapter, independent of whether a verifier exists at all - they describe the
 * SHAPE of the adapter's history, not whether it currently has one wired up.
 * Both default to `true` ("omitted or true means yes" per the interface doc
 * comment); only a handful of adapters declare the `false` opt-out.
 *
 * Adding a verifier without a measurement fails this test, and so does flipping
 * `escalates`, `verifiesSlashSubmission`, or `requiresAgentSessionId` without
 * evidence in the adapter's own doc comment. That is the point: it forces the
 * evidence to exist first.
 */
import { describe, it, expect } from 'vitest';

const ADAPTER_CLASSES = [
  {
    name: 'claude', importPath: '../../src/main/agent/adapters/claude/claude-adapter', className: 'ClaudeAdapter',
    commandInjection: 'verifier', escalates: true,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'transcript JSONL records slash invocations and user turns on submit; the shipped reference implementation',
  },
  {
    name: 'codex', importPath: '../../src/main/agent/adapters/codex/codex-adapter', className: 'CodexAdapter',
    commandInjection: 'verifier', escalates: true,
    verifiesSlashSubmission: false, requiresAgentSessionId: true,
    reason: 'measured 61-108ms flat against a 4.6s turn, proven in-app (confirmed a real record, escalated a forced miss), extractor pinned to a real rollout capture',
  },
  {
    name: 'gemini', importPath: '../../src/main/agent/adapters/gemini/gemini-adapter', className: 'GeminiAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'measured 5504ms / 6302ms and twice never within 25s: writes on message completion',
  },
  {
    name: 'qwen', importPath: '../../src/main/agent/adapters/qwen-code/qwen-adapter', className: 'QwenAdapter',
    commandInjection: 'verifier', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'measured 443-696ms, but the resolver builds its path from a CAPTURED session id and has never run against a live Qwen session in-app',
  },
  {
    name: 'opencode', importPath: '../../src/main/agent/adapters/opencode/opencode-adapter', className: 'OpenCodeAdapter',
    commandInjection: 'verifier', escalates: false,
    verifiesSlashSubmission: false, requiresAgentSessionId: true,
    reason: 'measured 64-95ms, but a REMOTE session has no local row and would report failed on every delivery',
  },
  {
    name: 'copilot', importPath: '../../src/main/agent/adapters/copilot/copilot-adapter', className: 'CopilotAdapter',
    commandInjection: 'verifier', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: false,
    reason: 'measured 36-38ms, but the harness matched a nonce SUBSTRING and no real capture pins the exact-match extractor',
  },
  {
    name: 'aider', importPath: '../../src/main/agent/adapters/aider/aider-adapter', className: 'AiderAdapter',
    commandInjection: 'verifier', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: false,
    reason: 'markdown format known from a real fixture; the per-session file (--chat-history-file) is built from docs; not installed here, so unmeasured',
  },
  {
    name: 'cursor', importPath: '../../src/main/agent/adapters/cursor/cursor-adapter', className: 'CursorAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'measured turn-end flushed: 5766ms/5446ms appends landing within ~40ms of the turn ending',
  },
  {
    name: 'droid', importPath: '../../src/main/agent/adapters/droid/droid-adapter', className: 'DroidAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'measured unreliable: 564ms best against a 3202ms worst, unrelated to turn length',
  },
  {
    name: 'kimi', importPath: '../../src/main/agent/adapters/kimi/kimi-adapter', className: 'KimiAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'Kimi Code 2.x wire flush on submit is unmeasured: no real run yet',
  },
  {
    name: 'warp', importPath: '../../src/main/agent/adapters/warp/warp-adapter', className: 'WarpAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'no history file accessible via CLI',
  },
  {
    name: 'ollama', importPath: '../../src/main/agent/adapters/ollama/ollama-adapter', className: 'OllamaAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: '`ollama run` keeps no session history',
  },
  {
    name: 'grok', importPath: '../../src/main/agent/adapters/grok/grok-adapter', className: 'GrokAdapter',
    commandInjection: 'verifier', escalates: false,
    verifiesSlashSubmission: false, requiresAgentSessionId: true,
    reason: 'measured 313ms flush-on-submit against a 2.1s turn (grok 1.0.0), but records carry no timestamps to bound the match window and the resolver has never been proven in-app; slash input runs in the TUI palette and never becomes a chat_history turn',
  },
  {
    name: 'antigravity', importPath: '../../src/main/agent/adapters/antigravity/antigravity-adapter', className: 'AntigravityAdapter',
    commandInjection: 'verifier', escalates: false,
    verifiesSlashSubmission: false, requiresAgentSessionId: true,
    reason: 'measured 2026-08-16 vs agy 1.1.13: 84ms worst transcript append (submit-time flush); slash text is rejected client-side and never recorded',
  },
  {
    name: 'goose', importPath: '../../src/main/agent/adapters/goose/goose-adapter', className: 'GooseAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'the adapter reads its hooks and its session database (user turns are `messages` rows), built from Goose docs and source without a live Goose, so a verifier needs the flush-on-submit measurement first; this null is "not measured yet", not "nothing to verify against"',
  },
  {
    name: 'kilo', importPath: '../../src/main/agent/adapters/kilo/kilo-adapter', className: 'KiloAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: false, requiresAgentSessionId: true,
    reason: 'Kilo keeps OpenCode 1\'s session database, but its flush-on-submit timing was not measured on 7.8.40, so no verifier yet; slash input runs in the TUI and is never stored, as in OpenCode',
  },
  {
    name: 'hermes', importPath: '../../src/main/agent/adapters/hermes/hermes-adapter', className: 'HermesAdapter',
    commandInjection: 'null', escalates: false,
    verifiesSlashSubmission: true, requiresAgentSessionId: true,
    reason: 'flush on submit for the gateway-owned SQLite history has not been measured',
  },
] as const;

function reasonFor(name: string): string {
  return ADAPTER_CLASSES.find((entry) => entry.name === name)?.reason ?? '';
}

describe('Adapter getSubmissionVerifier implementation', () => {
  it.each(ADAPTER_CLASSES)(
    '$name adapter implements getSubmissionVerifier method',
    async ({ importPath, className }) => {
      const module = await import(importPath);
      const AdapterClass = module[className] as new () => { getSubmissionVerifier: (contextType: string) => unknown };
      const adapter = new AdapterClass();

      expect(typeof adapter.getSubmissionVerifier).toBe('function');
    },
  );

  it.each(ADAPTER_CLASSES)(
    '$name adapter matches its recorded command-injection verdict',
    async ({ importPath, className, name, commandInjection, reason }) => {
      const module = await import(importPath);
      const AdapterClass = module[className] as new () => { getSubmissionVerifier: (contextType: string) => unknown };
      const adapter = new AdapterClass();

      const pasteVerifier = adapter.getSubmissionVerifier('paste');
      const commandVerifier = adapter.getSubmissionVerifier('command-injection');

      if (commandInjection === 'verifier') {
        // A regression to null silently degrades this adapter to time-based
        // settle, losing retry-on-Enter recovery and escalation.
        expect(
          typeof commandVerifier,
          `${name} should return a command-injection verifier (${reason})`,
        ).toBe('function');
      } else {
        // A regression to non-null means a verifier was added WITHOUT a
        // measurement, which is how a false `failed` reaches escalation and
        // restarts a session that was working. Record the measurement in
        // docs/architecture/automations/command-injection-measurements.md and update this table together.
        expect(commandVerifier).toBeNull();
      }

      // Never `undefined` or any other type, in either context.
      expect([null, 'function']).toContain(
        pasteVerifier === null ? null : typeof pasteVerifier,
        `${name} paste verifier should be null or function`
      );
      expect([null, 'function']).toContain(
        commandVerifier === null ? null : typeof commandVerifier,
        `${name} command-injection verifier should be null or function`
      );
    },
  );

  it.each(ADAPTER_CLASSES)(
    '$name adapter matches its recorded escalation tier',
    async ({ importPath, className, name, escalates: shouldEscalate }) => {
      const module = await import(importPath);
      const AdapterClass = module[className] as new () => {
        getSubmissionVerifier: (contextType: string) => unknown;
        canEscalateOnVerificationFailure?: () => boolean;
      };
      const adapter = new AdapterClass();

      // EFFECTIVE escalation, not just the flag. An adapter with no verifier
      // never escalates whatever the flag says, because `submitKeystrokes` only
      // pushes to `unconfirmedCommands` when `canVerify` is true, and
      // `TerminalSubmitScheduler.escalate` reads that list. So the no-verifier
      // adapters below record `escalates: false` and are not asked to declare a
      // redundant override.
      const hasVerifier = adapter.getSubmissionVerifier('command-injection') !== null;
      const escalates = hasVerifier && adapter.canEscalateOnVerificationFailure?.() !== false;

      // THE SAFETY INVARIANT, in both directions.
      //
      // Losing an escalation costs a recovery that only fires after five failed
      // retries. Gaining a wrong one restarts a session and destroys live work,
      // and it does so on EVERY delivery, because the resolver bugs that cause
      // it (a path that never resolves, a session id never captured, a stored
      // text that never trim-equals) are permanent rather than intermittent.
      //
      // So a `true` here is a claim that this adapter's own verifier has been
      // watched confirming a real submission in a running app, not merely that
      // its CLI was measured. If this test failed because you flipped a flag,
      // run the mock-CLI recipe in docs/architecture/automations/command-injection-support-matrix.md first and record
      // the result there in the same change.
      expect(
        escalates,
        `${name} escalation tier changed: ${reasonFor(name)}`,
      ).toBe(shouldEscalate);
    },
  );

  it.each(ADAPTER_CLASSES)(
    '$name adapter matches its recorded slash-submission verifiability',
    async ({ importPath, className, name, verifiesSlashSubmission: shouldVerifySlashSubmission }) => {
      const module = await import(importPath);
      const AdapterClass = module[className] as new () => {
        canVerifySlashSubmission?: () => boolean;
      };
      const adapter = new AdapterClass();

      // EFFECTIVE value, mirroring exactly how `prepareInjectionPlan`
      // (src/main/transition-engine/injection-plan.ts) reads it: omitted or
      // `true` means the adapter's history can confirm a slash submission, so
      // only an explicit `false` opts out. Deliberately NOT gated on whether a
      // verifier exists today (unlike `escalates` above) - this flag describes
      // the SHAPE of the adapter's history, not today's verifier wiring.
      const verifiesSlashSubmission = adapter.canVerifySlashSubmission?.() !== false;

      // THE SAFETY INVARIANT, in both directions.
      //
      // Losing the `false` declaration (Codex or OpenCode regressing back to
      // the default) makes prepareInjectionPlan treat their slash
      // auto_commands as verifiable again. Both CLIs handle slash input
      // entirely in the TUI and never write it to their history, so absence
      // is ambiguous between "the CLI rejected it" and "the CLI ran it
      // client-side" - and misreading the second as a failure escalates to a
      // session restart that destroys live work.
      //
      // Gaining an unwarranted `false` on any other adapter silently tags its
      // slash auto_commands `verify: 'none'` for an adapter that could
      // actually confirm them, losing the retry-on-Enter recovery for no
      // reason.
      expect(
        verifiesSlashSubmission,
        `${name} slash-submission verifiability changed; see canVerifySlashSubmission on the adapter and docs/architecture/automations/command-injection-support-matrix.md`,
      ).toBe(shouldVerifySlashSubmission);
    },
  );

  it.each(ADAPTER_CLASSES)(
    '$name adapter matches its recorded agent-session-id requirement for verification',
    async ({ importPath, className, name, requiresAgentSessionId: shouldRequireAgentSessionId }) => {
      const module = await import(importPath);
      const AdapterClass = module[className] as new () => {
        requiresAgentSessionIdForVerification?: () => boolean;
      };
      const adapter = new AdapterClass();

      // EFFECTIVE value, mirroring exactly how the shared command-injection
      // wrapper (src/main/transition-engine/injection-plan.ts) reads it:
      // omitted or `true` is the norm, since almost every adapter keys its
      // transcript by session id. Deliberately NOT gated on whether a
      // verifier exists today, for the same reason as above - this flag
      // describes the SHAPE of the adapter's history.
      const requiresAgentSessionId = adapter.requiresAgentSessionIdForVerification?.() !== false;

      // THE SAFETY INVARIANT, in both directions.
      //
      // Losing the `false` declaration (Aider or Copilot regressing back to
      // the default) makes the shared wrapper short-circuit before their
      // verifier ever runs whenever no agent_session_id is at hand (an Aider
      // session with no id writes Aider's shared per-directory history file,
      // which `cwd` alone identifies; Copilot's history is a single global
      // file with no session id in it at all). A short-circuited verifier is
      // worse than no verifier: the burst still retries and then reports
      // `failed` instead of staying silently `unconfirmed`.
      //
      // Gaining an unwarranted `false` on any other adapter lets its verifier
      // run before a session id is resolved, scanning without one and reading
      // the wrong history file.
      expect(
        requiresAgentSessionId,
        `${name} agent-session-id requirement changed; see requiresAgentSessionIdForVerification on the adapter and docs/architecture/automations/command-injection-support-matrix.md`,
      ).toBe(shouldRequireAgentSessionId);
    },
  );

  it('every adapter declaring it cannot verify slash submissions says so explicitly', async () => {
    // `canVerifySlashSubmission` returning false makes prepareInjectionPlan tag
    // a slash auto_command `verify: 'none'`. That is only meaningful for an
    // adapter that HAS a verifier - otherwise the command is unverifiable
    // anyway - so the flag must never be the reason a verifier looks absent.
    for (const entry of ADAPTER_CLASSES) {
      const module = await import(entry.importPath);
      const AdapterClass = module[entry.className] as new () => {
        canVerifySlashSubmission?: () => boolean;
      };
      const adapter = new AdapterClass();
      if (adapter.canVerifySlashSubmission === undefined) continue;
      expect(typeof adapter.canVerifySlashSubmission()).toBe('boolean');
    }
  });

  it('every registered adapter has a row in ADAPTER_CLASSES', async () => {
    // Without this, the table above is opt-in and the file's whole premise
    // ("`null` is a DECLARED ANSWER, not an omission") holds only for adapters
    // someone remembered to add. Goose shipped absent from it and every
    // assertion here still passed, because each one is an `it.each` OVER the
    // table: an adapter that is not in the table is not tested, so its
    // escalation tier could be flipped without evidence and nothing would go
    // red. Adding an adapter to the registry now forces a row, which forces
    // the reason string, which forces the measurement.
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    const tabledNames = ADAPTER_CLASSES.map((entry) => entry.name);
    // The registry keys qwen-code as 'qwen'; the table matches it by that name.
    const missing = agentRegistry.list().filter((name) => !tabledNames.includes(name));
    expect(
      missing,
      `Adapter(s) ${JSON.stringify(missing)} are registered but have no ADAPTER_CLASSES row, `
      + 'so their verifier verdict and escalation tier are unpinned. Add a row with the '
      + 'evidence for each value (see this file\'s docstring and docs/architecture/automations/command-injection-support-matrix.md).',
    ).toEqual([]);
  });

  it('every registered adapter implements getSubmissionVerifier', async () => {
    const { agentRegistry } = await import('../../src/main/agent/agent-registry');
    for (const adapterName of agentRegistry.list()) {
      const adapter = agentRegistry.get(adapterName);
      expect(typeof adapter?.getSubmissionVerifier).toBe(
        'function',
        `${adapterName} adapter missing getSubmissionVerifier method`
      );
    }
  });
});
