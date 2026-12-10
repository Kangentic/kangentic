import fs from 'node:fs';
import path from 'node:path';
import { adapterSetupReporter } from '../../shared/adapter-setup-report';
import { execVersion } from '../../shared/exec-version';
import {
  HERMES_MCP_SERVER_NAME,
  HERMES_PLUGIN_MANIFEST,
  HERMES_PLUGIN_NAME,
  HERMES_PLUGIN_SOURCE,
  KANGENTIC_MCP_CALLER_ENV,
} from './kangentic-plugin';
import { hermesStateDatabasePath } from './state-store';

/**
 * Kangentic's own Hermes profile, cloned once from the user's default.
 *
 * Hermes v1.0.0 runs every session through one shared gateway per host. Three things a task needs
 * are settings of the profile, never of one launch: which client variables reach a session's tool
 * commands (`terminal.client_env_passthrough`, so each task's commands carry its own
 * `KANGENTIC_TASK_ID`), the MCP servers, and the plugins. Kangentic sets them in a profile of its
 * own, so the user's default profile is never edited.
 *
 * Every change goes through Hermes's own CLI (`profile create`, `config set`, `plugins enable`), so
 * the cloned config keeps its comments and Kangentic carries no YAML writer. `--no-alias` keeps
 * Hermes from installing a `kangentic` launcher, which would shadow Kangentic's own. Never run
 * `hermes gateway stop` for this profile: it parks the profile, and later launches time out.
 */
export const KANGENTIC_HERMES_PROFILE = 'kangentic';

/** Set in the profile's `.env`, which Hermes resolves for `${VAR}` in MCP config. */
export const KANGENTIC_MCP_URL_ENV = 'KANGENTIC_MCP_URL';
export const KANGENTIC_MCP_TOKEN_ENV = 'KANGENTIC_MCP_TOKEN';

/** Bump when the settings below change, so an existing profile is set up again. */
const PROFILE_SETUP_VERSION = 1;
const SETUP_MARKER = 'kangentic-setup.json';

const CREATE_TIMEOUT_MS = 120_000;
const CONFIG_TIMEOUT_MS = 30_000;

/** Each `hermes config set` the profile needs, as `[key, value]`. Values are fixed words. */
export const PROFILE_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['terminal.client_env_passthrough', `[KANGENTIC_TASK_ID,${KANGENTIC_MCP_CALLER_ENV}]`],
  [`mcp_servers.${HERMES_MCP_SERVER_NAME}.url`, `\${${KANGENTIC_MCP_URL_ENV}}`],
  [`mcp_servers.${HERMES_MCP_SERVER_NAME}.headers.X-Kangentic-Token`, `\${${KANGENTIC_MCP_TOKEN_ENV}}`],
];

export type ProfileSetupStage = 'home' | 'create' | 'config' | 'plugin' | 'enable';

export type ProfileSetupOutcome =
  | { ready: true; directory: string }
  | { ready: false; stage: ProfileSetupStage };

type RunHermes = (cliPath: string, timeoutMs: number, args: readonly string[]) => Promise<unknown>;


/** The profile's folder, or '' when the Hermes home cannot be found. */
export function kangenticProfileDirectory(): string {
  const databasePath = hermesStateDatabasePath(KANGENTIC_HERMES_PROFILE);
  return databasePath ? path.dirname(databasePath) : '';
}

/** Why Kangentic's tools are missing from a Hermes session, in words a user acts on. */
export function profileSetupFailureReason(stage: ProfileSetupStage): string {
  return stage === 'home'
    ? 'Kangentic could not find the Hermes home folder, so its Hermes profile is not set up.'
    : 'Kangentic could not set up its Hermes profile. Check that Hermes Agent v1.0.0 or later is installed.';
}

async function writeIfChanged(file: string, content: string): Promise<void> {
  const current = await fs.promises.readFile(file, 'utf8').catch(() => null); // report-ok: a missing file is written below.
  if (current !== content) await fs.promises.writeFile(file, content, 'utf8');
}

/**
 * One setup per profile folder. Every Hermes CLI on this machine shares the home folder, so the
 * folder is the key, and `buildCommand` can read the answer without knowing which CLI ran it.
 */
export class HermesProfileSetup {
  private readonly pending = new Map<string, Promise<ProfileSetupOutcome>>();
  private readonly settled = new Map<string, ProfileSetupOutcome>();

  constructor(private readonly runHermes: RunHermes = (cliPath, timeoutMs, args) => execVersion(cliPath, timeoutMs, args)) {}

  /** The answer for the current home folder, or null before a setup there has finished. */
  status(): ProfileSetupOutcome | null {
    return this.settled.get(kangenticProfileDirectory()) ?? null;
  }

  /** Set the profile up once per home folder; later calls share the first answer, a failure is retried. */
  ensure(cliPath: string): Promise<ProfileSetupOutcome> {
    const directory = kangenticProfileDirectory();
    let setup = this.pending.get(directory);
    if (!setup) {
      setup = this.setUp(cliPath, directory).then((outcome) => {
        this.settled.set(directory, outcome);
        if (!outcome.ready) this.pending.delete(directory);
        return outcome;
      });
      this.pending.set(directory, setup);
    }
    return setup;
  }

  /** Forget every answer, after the CLI changed on disk. */
  reset(): void {
    this.pending.clear();
    this.settled.clear();
  }

  private async setUp(cliPath: string, directory: string): Promise<ProfileSetupOutcome> {
    if (!directory) return { ready: false, stage: 'home' };
    let stage: ProfileSetupStage = 'create';
    try {
      if (!fs.existsSync(directory)) {
        await this.runHermes(cliPath, CREATE_TIMEOUT_MS, ['profile', 'create', KANGENTIC_HERMES_PROFILE, '--clone', '--no-alias']);
      }
      stage = 'plugin';
      const pluginDirectory = path.join(directory, 'plugins', HERMES_PLUGIN_NAME);
      await fs.promises.mkdir(pluginDirectory, { recursive: true });
      await writeIfChanged(path.join(pluginDirectory, 'plugin.yaml'), HERMES_PLUGIN_MANIFEST);
      await writeIfChanged(path.join(pluginDirectory, '__init__.py'), HERMES_PLUGIN_SOURCE);
      const markerPath = path.join(directory, SETUP_MARKER);
      const marker = await fs.promises.readFile(markerPath, 'utf8').catch(() => ''); // report-ok: no marker means set up now.
      if (marker !== JSON.stringify({ version: PROFILE_SETUP_VERSION })) {
        stage = 'config';
        for (const [key, value] of PROFILE_SETTINGS) {
          await this.runHermes(cliPath, CONFIG_TIMEOUT_MS, ['-p', KANGENTIC_HERMES_PROFILE, 'config', 'set', '--force', key, value]);
        }
        stage = 'enable';
        await this.runHermes(cliPath, CONFIG_TIMEOUT_MS, ['-p', KANGENTIC_HERMES_PROFILE, 'plugins', 'enable', HERMES_PLUGIN_NAME]);
        await fs.promises.writeFile(markerPath, JSON.stringify({ version: PROFILE_SETUP_VERSION }), 'utf8');
      }
      return { ready: true, directory };
    } catch (error) {
      adapterSetupReporter.report(error, { tags: { agent: 'hermes', stage } });
      return { ready: false, stage };
    }
  }
}

/**
 * Put this launch's MCP URL and token in the profile's `.env`, which the profile's MCP config names.
 * Only the two lines change; every other line, the user's keys among them, stays as it was. A
 * gateway that already connected picks the change up on its next reconnect.
 */
export function writeKangenticMcpEnv(directory: string, url: string, token: string): void {
  const envPath = path.join(directory, '.env');
  const wanted = new Map([[KANGENTIC_MCP_URL_ENV, url], [KANGENTIC_MCP_TOKEN_ENV, token]]);
  try {
    let current = '';
    try {
      current = fs.readFileSync(envPath, 'utf8');
    } catch {
      // report-ok: a profile with no .env yet gets one below.
    }
    const lines = current ? current.split('\n') : [];
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const seen = new Set<string>();
    const next = lines.map((line) => {
      const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
      if (!name || !wanted.has(name)) return line;
      seen.add(name);
      return `${name}=${wanted.get(name)}`;
    });
    for (const [name, value] of wanted) {
      if (!seen.has(name)) next.push(`${name}=${value}`);
    }
    const content = next.join('\n') + '\n';
    if (content !== current) fs.writeFileSync(envPath, content, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    adapterSetupReporter.report(error, { tags: { agent: 'hermes', stage: 'env' } });
  }
}
