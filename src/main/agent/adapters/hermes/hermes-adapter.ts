import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_TERMINAL_BACKGROUND } from '../../../../shared/terminal/terminal-background';
import {
  ActivityDetection,
  type AdapterRuntimeStrategy,
  type AgentCapabilities,
  type AgentPermissionEntry,
  type ExitSequenceStep,
  type PermissionMode,
} from '../../../../shared/types';
import type { AgentAdapter, SpawnCommandOptions } from '../../agent-adapter';
import { DiscoveryWarmup, SPAWN_DISCOVERY_SETTLE_MS } from '../../shared/discovery-warmup';
import { execVersion } from '../../shared/exec-version';
import { shimFamilyKey } from '../../shared/shim-family-key';
import { interpolateTemplate } from '../../shared/template-utils';
import { callerInArgumentsUrl, callerOfSessionUrl } from '../../mcp-http/caller-url';
import { buildHermesCommand } from './command-builder';
import { HermesDetector } from './detector';
import { KANGENTIC_MCP_CALLER_ENV } from './kangentic-plugin';
import { HermesProgramStatusParser } from './program-status-parser';
import { HermesProfileSetup, KANGENTIC_HERMES_PROFILE, profileSetupFailureReason, writeKangenticMcpEnv } from './profile-setup';
import { parseHermesSessionRef } from './session-id';
import { identifyHermesUserSetupFailure } from './startup-failure';
import { hermesStateDatabasePath, readHermesCompletedTurn, readHermesResumeTarget } from './state-store';
import { readHermesTranscript, readHermesTranscriptPage, readHermesToolCounts, readHermesUsage } from './transcript-parser';

export function parseHermesEffortLevels(help: string): string[] {
  const advertised = /--reasoning\s+LEVEL\s+Reasoning effort for this session:\s+([a-z,\s]+?)\.\s/iu.exec(help)?.[1];
  return advertised?.replace(/\bor\s+/gu, '').split(',').map((level) => level.trim()).filter(Boolean) ?? [];
}

function recordedConversation(sessionId: string | null | undefined): { id: string; dbPath: string } | null {
  const ref = sessionId ? parseHermesSessionRef(sessionId) : null;
  return ref ? { id: ref.id, dbPath: hermesStateDatabasePath(ref.profile) } : null;
}

export class HermesAdapter implements AgentAdapter {
  readonly name = 'hermes';
  readonly displayName = 'Hermes Agent';
  readonly sessionType = 'hermes_agent';
  readonly processNames = ['hermes'];
  readonly supportsCallerSessionId = false;
  readonly capturesInteractiveSessionId = true;
  readonly freshPromptDelivery = 'command-line';
  readonly resumePromptDelivery = 'command-line';
  readonly restoresPermissionModeOnResume = true;
  // v0.23.6 keeps the launch model and effort on --resume, and refuses a conflicting flag.
  readonly resumeKeepsSessionModel = true;
  readonly scopesTranscriptReadsByTime = true;
  readonly permissions: AgentPermissionEntry[] = [
    { mode: 'default', label: 'Default' },
    { mode: 'bypassPermissions', label: 'Bypass Permissions' },
  ];
  readonly defaultPermission: PermissionMode = 'default';
  // One gateway holds one MCP connection for every session; the profile's plugin names the caller.
  readonly kangenticMcp = 'caller-in-arguments' as const;

  readonly runtime: AdapterRuntimeStrategy = {
    reportsTurnEnd: true,
    activity: ActivityDetection.hooksAndPty(),
    streamOutput: {
      capturesSessionId: true,
      createParser: (environment) => new HermesProgramStatusParser(environment?.OSC7577_TOKEN),
    },
    confirmTurnEnd: (sessionId, turnStartedAt) => {
      const conversation = recordedConversation(sessionId);
      return conversation ? readHermesCompletedTurn(conversation.dbPath, conversation.id, turnStartedAt) : 'unconfirmed';
    },
    confirmResumeTarget: (sessionId, cwd, mode) => {
      const conversation = recordedConversation(sessionId);
      return conversation ? readHermesResumeTarget(conversation.dbPath, conversation.id, cwd, mode) : 'unverified';
    },
    sessionId: { conversationStartsAtFirstPrompt: false },
  };

  private readonly detector = new HermesDetector();
  private readonly warmup = new DiscoveryWarmup();
  private readonly efforts = new Map<string, string[]>();
  private readonly queryFiles = new Map<string, string>();
  private readonly profileSetup = new HermesProfileSetup();

  detect: AgentAdapter['detect'] = (overridePath, options) => this.detector.detect(overridePath, options);

  invalidateDetectionCache(): void {
    this.detector.invalidateCache();
    this.warmup.reset();
    this.efforts.clear();
    this.profileSetup.reset();
  }

  async discoverCapabilities(cliPath: string): Promise<AgentCapabilities> {
    const key = shimFamilyKey(cliPath);
    try {
      const { stdout } = await execVersion(cliPath, 5000, ['chat', '--help']);
      this.efforts.set(key, parseHermesEffortLevels(stdout));
    } catch {
      // report-ok: capability help is best effort; a previous answer remains valid.
    }
    return { supportsModelOverride: true, effortLevels: this.efforts.get(key) ?? [] };
  }

  async ensureTrust(): Promise<void> {
    const cliPaths = this.detector.liveFoundPaths();
    await Promise.all([
      this.warmup.settle(cliPaths, (cliPath) => this.discoverCapabilities(cliPath), SPAWN_DISCOVERY_SETTLE_MS),
      cliPaths.length > 0 ? this.profileSetup.ensure(cliPaths[0]) : Promise.resolve(null),
    ]);
  }

  buildCommand(options: SpawnCommandOptions): string {
    const level = options.effort?.trim();
    const effort = level && this.efforts.get(shimFamilyKey(options.agentPath))?.includes(level) ? level : undefined;
    const queryFile = options.prompt?.trim() && options.ptySessionId && options.eventsOutputPath
      ? path.join(path.dirname(options.eventsOutputPath), 'hermes-query.txt')
      : undefined;
    const profile = this.profileSetup.status();
    // A fresh session starts in Kangentic's profile once it is set up; without it, in the user's own.
    const command = buildHermesCommand(options, effort, queryFile, profile?.ready ? KANGENTIC_HERMES_PROFILE : undefined);
    const sharedUrl = options.mcpServerEnabled && options.mcpServerUrl ? callerInArgumentsUrl(options.mcpServerUrl) : undefined;
    if (profile?.ready && sharedUrl && options.mcpServerToken) {
      writeKangenticMcpEnv(profile.directory, sharedUrl, options.mcpServerToken);
    }
    if (queryFile && options.ptySessionId && options.prompt) {
      const temporaryFile = queryFile + '.' + randomBytes(8).toString('hex');
      try {
        // sync-write-ok: the command must see the whole private prompt file as soon as it starts.
        fs.writeFileSync(temporaryFile, options.prompt, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        // sync-write-ok: publish the complete prompt at its launch path.
        fs.renameSync(temporaryFile, queryFile);
      } finally {
        // sync-write-ok: remove a partially written launch file if a write failed.
        fs.rmSync(temporaryFile, { force: true });
      }
      this.queryFiles.set(options.ptySessionId, queryFile);
    }
    return command;
  }

  buildEnv(options: SpawnCommandOptions): Record<string, string> {
    const background = options.terminalBackground ?? '';
    const caller = options.mcpServerEnabled ? callerOfSessionUrl(options.mcpServerUrl) : undefined;
    return {
      // Sent to the gateway with this session only (terminal.client_env_passthrough), where the
      // profile's plugin copies it into each call to Kangentic's tools.
      ...(caller ? { [KANGENTIC_MCP_CALLER_ENV]: caller } : {}),
      OSC7577_TOKEN: randomBytes(24).toString('base64url'),
      TERMINAL_CWD: options.cwd,
      // With no background set, Hermes asks the terminal (OSC 11), and a late reply lands in the
      // first prompt. The user's HERMES_LIGHT and HERMES_TUI_THEME still win over this one.
      HERMES_TUI_BACKGROUND: /^#(?:[\da-f]{3}|[\da-f]{6})$/iu.test(background) ? background : DEFAULT_TERMINAL_BACKGROUND,
    };
  }

  removeHooks(_directory: string, sessionId?: string): void {
    if (!sessionId) return;
    const queryFile = this.queryFiles.get(sessionId);
    if (!queryFile) return;
    // sync-write-ok: releasing the session's one private query file before the worktree is removed.
    fs.rmSync(queryFile, { force: true });
    this.queryFiles.delete(sessionId);
  }

  interpolateTemplate = interpolateTemplate;
  identifyUserSetupFailure = identifyHermesUserSetupFailure;

  getSubmissionVerifier(): null {
    return null;
  }

  kangenticMcpBlockedReason(): string | null {
    const outcome = this.profileSetup.status();
    return outcome && !outcome.ready ? profileSetupFailureReason(outcome.stage) : null;
  }

  /**
   * Measured on v1.0.0: the shared gateway never cancels a turn whose client went away, and a
   * mid-turn Ctrl+C sends `session.interrupt`. So every close types the sequence below first.
   */
  closeLeavesTurnRunning(): boolean {
    return true;
  }

  getExitSequence(): ExitSequenceStep[] {
    return ['\x1b', { delayMs: 100 }, '\x03', { delayMs: 300 }, '\x03'];
  }

  detectFirstOutput(data: string): boolean {
    return data.includes('\x1b]7501;') || data.includes('\x1b]7577;');
  }

  async locateSessionHistoryFile(): Promise<null> {
    // The shared database contains other conversations and must not become a handoff artifact.
    return null;
  }

  parseTranscript: NonNullable<AgentAdapter['parseTranscript']> = async (sessionId, _cwd, place) => {
    const conversation = place ? null : recordedConversation(sessionId);
    return conversation ? readHermesTranscript(conversation.dbPath, conversation.id) : { entries: [], sourcePath: null };
  };

  readTranscriptPage: NonNullable<AgentAdapter['readTranscriptPage']> = async (sessionId, _cwd, request, place) => {
    const conversation = place ? null : recordedConversation(sessionId);
    return conversation
      ? readHermesTranscriptPage(conversation.dbPath, conversation.id, request)
      : { status: 'unavailable', reason: 'unsupported_agent' };
  };

  transcriptUsage: NonNullable<AgentAdapter['transcriptUsage']> = async ({ agentSessionId, place }) => {
    const conversation = place ? null : recordedConversation(agentSessionId);
    return conversation ? readHermesUsage(conversation.dbPath, conversation.id) : null;
  };

  transcriptToolCounts: NonNullable<AgentAdapter['transcriptToolCounts']> = async ({ agentSessionId, sinceMs, untilMs, place }) => {
    const conversation = place ? null : recordedConversation(agentSessionId);
    return conversation ? readHermesToolCounts(conversation.dbPath, conversation.id, sinceMs ?? null, untilMs ?? null) : null;
  };
}
