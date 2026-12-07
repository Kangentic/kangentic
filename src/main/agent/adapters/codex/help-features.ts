/**
 * The launch flags a Codex lists in its own `--help`, read once per binary.
 *
 * Codex has no version the command builder compares against. A flag it only
 * passes where the CLI lists it is found by asking that CLI, as Antigravity's
 * builder does (`antigravity/capability-discovery.ts`). Today that is one
 * flag, `--approve-for-me`: codex-cli 0.171.0 lists it on `codex`, `codex
 * resume` and `codex exec`, and an older Codex exits 2 on a flag it does not
 * know, so no session there would start.
 *
 * `detect` starts a read, `ensureTrust` waits for it (every spawn path awaits
 * that before `buildCommand`), and the builder reads the answer synchronously.
 * A binary nothing has read answers null, which the builder treats as a Codex
 * without the flag.
 */

import { execAsync, execFileAsync } from '../../../utility-process/off-main-exec';
import { quoteCmdExecutable } from '../../../../shared/shell-quote';
import { execCliForTarget, resolveCliTarget, type CliTarget, type SshCliPlace } from '../../shared/cli-target';
import { shimFamilyKey } from '../../shared/shim-family-key';

const HELP_TIMEOUT_MS = 5000;

/** Longest a help read on a host may take. The spawn waits for it no longer than its own bound. */
const HOST_HELP_TIMEOUT_MS = 15_000;

/** The program a host runs for `--help`: the CLI's name, found by the host's own shell. */
const HOST_CODEX_PROGRAM = 'codex';

/**
 * Run `<cliPath> [subcommand...] --help` and capture stdout.
 * On Windows, use shell invocation; on Unix, use direct execFile. A Codex
 * installed in a WSL distro runs there. `subcommand` is this module's own
 * fixed words, never a caller's text.
 */
export async function readCodexHelpText(cliPath: string, target: CliTarget | null, subcommand: readonly string[] = []): Promise<string> {
  const args = [...subcommand, '--help'];
  if (target) {
    const { stdout } = await execCliForTarget(target, args, { timeout: HELP_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    return stdout;
  }
  if (process.platform === 'win32') {
    const { stdout } = await execAsync(`${quoteCmdExecutable(cliPath)} ${args.join(' ')}`, {
      timeout: HELP_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  }
  const { stdout } = await execFileAsync(cliPath, args, {
    timeout: HELP_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

const APPROVE_FOR_ME_FLAG = '--approve-for-me';

/** What one Codex's help lists: the flags the command builder checks before passing them. */
export interface CodexHelpFeatures {
  /** `codex --help` lists `--model`, which every Codex this adapter has met does. Capability discovery reads it. */
  modelOverride: boolean;
  /** `codex --help` lists `--approve-for-me` (the TUI, and `codex resume`, which shares its options). */
  approveForMe: boolean;
  /** `codex exec --help` lists `--approve-for-me`. */
  execApproveForMe: boolean;
}

/** Whether `codex --help` names a `--model` or `-m` flag that takes a value. */
export function helpListsModelFlag(helpText: string): boolean {
  return /--model\s+<|--model\s+[A-Za-z]|-m\s+<|-m\s+[A-Za-z]/.test(helpText);
}

function featuresOf(helpText: string, execHelpText: string): CodexHelpFeatures {
  return {
    modelOverride: helpListsModelFlag(helpText),
    approveForMe: helpListsFlag(helpText, APPROVE_FOR_ME_FLAG),
    execApproveForMe: helpListsFlag(execHelpText, APPROVE_FOR_ME_FLAG),
  };
}

/**
 * Whether `helpText` lists `flag` as an option of its own. clap prints each
 * option at the start of a line indented two columns (`  -m, --model <MODEL>`)
 * or six without a short form (`      --approve-for-me`), and its description
 * ten columns in on the lines after. So a flag another option's description
 * mentions does not count, even where the wrap puts it first on a line.
 * `flag` is a plain `--name`, which needs no regex escaping, and a CRLF help
 * reads the same.
 */
export function helpListsFlag(helpText: string, flag: string): boolean {
  return new RegExp(`^ {1,8}(?:-\\w, )?${flag}(?=[ \\t\\r]|$)`, 'm').test(helpText);
}

type HelpReader = (cliPath: string, target: CliTarget | null, subcommand: readonly string[]) => Promise<string>;
type TargetResolver = (cliPath: string) => Promise<CliTarget | null>;

/**
 * The cached reads, one per binary and one per SSH host.
 *
 * Keyed by the shim family, since a spawn can hand the builder a sibling of
 * the detected shim (`resolveShimLaunch`). A read that failed stores nothing,
 * so the next `read` asks again. An entry is dropped when the detector sees
 * its binary replaced (`forget`), and a host's when its Codex reports another
 * version.
 */
export class CodexHelpFeaturesCache {
  private readonly features = new Map<string, CodexHelpFeatures>();
  private readonly reads = new Map<string, Promise<CodexHelpFeatures>>();
  private readonly hostFeatures = new Map<string, { version: string; features: CodexHelpFeatures }>();

  constructor(
    private readonly readHelp: HelpReader = readCodexHelpText,
    private readonly resolveTarget: TargetResolver = (cliPath) => resolveCliTarget(cliPath, true),
  ) {}

  /** What this binary's help lists, or null when nothing has read it. */
  featuresFor(cliPath: string): CodexHelpFeatures | null {
    return this.features.get(shimFamilyKey(cliPath)) ?? null;
  }

  /** What the help of the Codex on this host lists, or null when nothing has read it. */
  featuresForHost(hostId: string): CodexHelpFeatures | null {
    return this.hostFeatures.get(hostId)?.features ?? null;
  }

  /**
   * Read the help of the binary at `cliPath`, once. A caller that arrives
   * while a read runs shares it. Rejects when the top-level help cannot be
   * read; an `exec` help that cannot be read counts as not listing the flag.
   */
  read(cliPath: string): Promise<CodexHelpFeatures> {
    const key = shimFamilyKey(cliPath);
    const known = this.features.get(key);
    if (known) return Promise.resolve(known);
    const running = this.reads.get(key);
    if (running) return running;
    const read = this.readNow(cliPath)
      .then((features) => {
        // A `forget` during the read means the binary changed under it: its answer is the old binary's.
        if (this.reads.get(key) === read) this.features.set(key, features);
        return features;
      })
      .finally(() => {
        if (this.reads.get(key) === read) this.reads.delete(key);
      });
    this.reads.set(key, read);
    return read;
  }

  private async readNow(cliPath: string): Promise<CodexHelpFeatures> {
    // A distro whose facts cannot be read cannot be asked either, and is never asked as this machine.
    const target = await this.resolveTarget(cliPath);
    const [helpText, execHelpText] = await Promise.all([
      this.readHelp(cliPath, target, []),
      // report-ok: a Codex with no readable `exec` help gets no `exec` flag, which is how an older Codex is launched.
      this.readHelp(cliPath, target, ['exec']).catch(() => ''),
    ]);
    return featuresOf(helpText, execHelpText);
  }

  /**
   * Read the help of the Codex on an SSH host, once per version it reports.
   * Never rejects: a host that cannot be asked keeps no entry, and its
   * sessions launch as an older Codex's.
   */
  async readOnHost(place: SshCliPlace, version: string): Promise<void> {
    if (this.hostFeatures.get(place.hostId)?.version === version) return;
    this.hostFeatures.delete(place.hostId);
    const files = place.files;
    if (!files) return;
    const helpOf = async (subcommand: readonly string[]): Promise<string | null> => {
      const result = await files.runCommand({ file: HOST_CODEX_PROGRAM, args: [...subcommand, '--help'], timeoutMs: HOST_HELP_TIMEOUT_MS });
      return result.error || result.timedOut || result.code !== 0 ? null : result.stdout;
    };
    // report-ok: a host that dropped mid-read is a state, not a defect (`ssh-remote.md`); its sessions launch without the flag.
    const [helpText, execHelpText] = await Promise.all([helpOf([]), helpOf(['exec'])]).catch((): [null, null] => [null, null]);
    if (helpText === null) return;
    this.hostFeatures.set(place.hostId, { version, features: featuresOf(helpText, execHelpText ?? '') });
  }

  /** Read each of `cliPaths` that is unread and wait for them, `timeoutMs` at most. Never rejects. */
  async settle(cliPaths: readonly string[], timeoutMs: number): Promise<void> {
    // report-ok: a help that cannot be read leaves the session on the flags every Codex takes, and the next spawn asks again.
    const pending = cliPaths.filter((cliPath) => !this.featuresFor(cliPath)).map((cliPath) => this.read(cliPath).catch(() => null));
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /** Drop what is kept for the binary at `cliPath`, which changed on disk. */
  forget(cliPath: string): void {
    const key = shimFamilyKey(cliPath);
    this.features.delete(key);
    this.reads.delete(key);
  }

  /** Drop every local entry, for a detection cache that was invalidated. A host's entry is keyed by its version. */
  clear(): void {
    this.features.clear();
    this.reads.clear();
  }

  /** Test-only: seed what a read would have stored. */
  seedForTests(cliPath: string, features: CodexHelpFeatures): void {
    this.features.set(shimFamilyKey(cliPath), features);
  }
}
