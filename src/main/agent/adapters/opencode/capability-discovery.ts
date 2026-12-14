/**
 * OpenCode capability discovery: the model override flag, read from `--help`,
 * and the models the CLI lists (`opencode models --verbose` on OpenCode 1,
 * `opencode models --standalone` on OpenCode 2).
 *
 * No agent-wide effort levels: OpenCode's reasoning "variants" differ per
 * model (opencode.ai/docs/models). OpenCode 1's TUI takes none at launch, so it
 * gets no levels at all. OpenCode 2 lists each model's own variants in its
 * catalog, read through the activity plugin (`discoverOpenCodeV2Models`), and a
 * model with none gets no levels.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execAsync, execFileAsync } from '../../../utility-process/off-main-exec';
import { execCliForTarget, resolveCliTarget, type CliTarget } from '../../shared/cli-target';
import { ensureAnswerHomeDirectory, withAnswerRunDirectory } from '../../shared/answer-run-directory';
import { childProcessEnv } from '../../../shared/child-env';
import { quoteCmdExecutable } from '../../../../shared/utils/shell-quote';
import type { AgentCapabilities } from '../../../../shared/types';
import { buildHooks } from './hook-manager';
import { isOpenCodeV2 } from './version';


const HELP_TIMEOUT_MS = 5000;
/**
 * `opencode models` starts the CLI's provider layer, which loads the models.dev
 * catalog (from its cache, refreshing it in the background) and each connected
 * provider, so it gets more time than `--help`. Bounded, because the agent list
 * (`agent-list.ts`) waits on every adapter's discovery before it answers.
 */
const MODELS_TIMEOUT_MS = 10_000;
const MODELS_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Run `<cliPath> <args>` and capture stdout.
 * On Windows, use shell invocation; on Unix, use direct execFile. An OpenCode
 * installed in a WSL distro (`target`) runs there, through `wsl.exe`.
 */
async function readCliOutput(
  cliPath: string,
  target: CliTarget | null,
  args: string[],
  timeout: number,
  maxBuffer: number,
  local: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  if (target) return (await execCliForTarget(target, args, { timeout, maxBuffer })).stdout;
  if (process.platform === 'win32') {
    const { stdout } = await execAsync(`${quoteCmdExecutable(cliPath)} ${args.join(' ')}`, {
      timeout,
      windowsHide: true,
      maxBuffer,
      ...local,
    });
    return stdout;
  }
  const { stdout } = await execFileAsync(cliPath, args, { timeout, maxBuffer, ...local });
  return stdout;
}

function readHelpText(cliPath: string, target: CliTarget | null): Promise<string> {
  return readCliOutput(cliPath, target, ['--help'], HELP_TIMEOUT_MS, 1024 * 1024);
}

/** The models OpenCode lists, with the name the CLI gives each. */
export interface OpenCodeModelInventory {
  /** `provider/model` ids, in the CLI's own order. */
  models: string[];
  /** The CLI's `name` per id, made unique by the provider when two share one. */
  displayNames: Record<string, string>;
  /**
   * OpenCode 2: each model's reasoning variants, as OpenCode's catalog lists
   * them. A model with none, or one the catalog did not name, has no entry.
   */
  effortLevelsByModel?: Record<string, string[]>;
}

/** Each entry's name, with the provider added where two providers share one. */
function uniqueDisplayNames(entries: ReadonlyArray<{ id: string; name: string | null }>): Record<string, string> {
  const nameCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.name) nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  const displayNames: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.name) continue;
    const provider = entry.id.slice(0, entry.id.indexOf('/'));
    displayNames[entry.id] = (nameCounts.get(entry.name) ?? 0) > 1 ? `${entry.name} (${provider})` : entry.name;
  }
  return displayNames;
}

/** A `provider/model` line: no whitespace, at least one `/`, not JSON. */
const MODEL_ID_LINE = /^[^\s{}"[\]]+\/\S+$/;

/**
 * Parse `opencode models --verbose`. Source: `packages/opencode/src/cli/cmd/models.ts`
 * at v1.18.31 (opencode.ai/docs/cli/#models). The command lists only the
 * providers the user has connected (credentials, config, or a plugin; the
 * `Provider.list()` state in `provider/provider.ts`), one `<providerID>/<modelID>`
 * line per model. `--verbose` follows each line with that model's JSON,
 * pretty-printed with a two-space indent, whose `name` is the label OpenCode's
 * own picker shows. `--refresh` would print a "Models cache refreshed" line
 * first; a line that is neither an id nor JSON is skipped.
 *
 * Checked against a real 1.18.31 run (`tests/fixtures/opencode-models-verbose.txt`):
 * every id line is followed by its block, and every block closes with `}` at
 * column 0, which is the source's `JSON.stringify(model, null, 2)`.
 */
export function parseOpenCodeModels(output: string): OpenCodeModelInventory {
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  const entries: Array<{ id: string; name: string | null }> = [];
  const seenIds = new Set<string>();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index].trim();
    index += 1;
    if (!MODEL_ID_LINE.test(line)) continue;
    let name: string | null = null;
    // A verbose block starts with `{` on the next line and ends with the first
    // `}` back at column 0.
    if (index < lines.length && lines[index].startsWith('{')) {
      const blockStart = index;
      while (index < lines.length && !lines[index].startsWith('}')) index += 1;
      const block = lines.slice(blockStart, index + 1).join('\n');
      index += 1;
      try {
        const parsed = JSON.parse(block) as unknown;
        if (parsed && typeof parsed === 'object' && typeof (parsed as { name?: unknown }).name === 'string') {
          name = ((parsed as { name: string }).name).trim() || null;
        }
      } catch {
        // A block that does not parse leaves the id unnamed.
      }
    }
    if (!seenIds.has(line)) {
      seenIds.add(line);
      entries.push({ id: line, name });
    }
  }

  return { models: entries.map((entry) => entry.id), displayNames: uniqueDisplayNames(entries) };
}

/** One model in the catalog the OpenCode 2 plugin writes for discovery (`catalogEntries` in it). */
export interface OpenCodeCatalogModel {
  id: string;
  /** The base model's id, when OpenCode serves this one at another speed. */
  modelId?: string;
  name?: string;
  variants: string[];
  /** The context size, 0 when OpenCode does not know it. */
  context: number;
}

/**
 * Read the catalog file the OpenCode 2 plugin writes in catalog mode
 * (`kangenticOpenCodeCatalog: 1`). Anything else, or an entry that is not one,
 * reads as nothing: the catalog only adds to the list `opencode models` printed.
 */
export function parseOpenCodeCatalog(raw: string): OpenCodeCatalogModel[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // report-ok: a catalog cut short is no catalog, and the printed list still stands.
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { kangenticOpenCodeCatalog?: unknown }).kangenticOpenCodeCatalog !== 1) return [];
  const models = (parsed as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];
  return models.flatMap((value): OpenCodeCatalogModel[] => {
    if (!value || typeof value !== 'object') return [];
    const entry = value as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !entry.id.includes('/')) return [];
    const variants = Array.isArray(entry.variants) ? entry.variants.filter((variant): variant is string => typeof variant === 'string' && variant.length > 0) : [];
    return [{
      id: entry.id,
      ...(typeof entry.modelId === 'string' ? { modelId: entry.modelId } : {}),
      ...(typeof entry.name === 'string' && entry.name.trim() ? { name: entry.name.trim() } : {}),
      variants,
      context: typeof entry.context === 'number' && Number.isFinite(entry.context) && entry.context > 0 ? entry.context : 0,
    }];
  });
}

/**
 * OpenCode 2's models: the ids `opencode models --standalone` printed, which
 * are the list, named and given their variants by the catalog. The printed list
 * is the authority because it is read after OpenCode's plugins settle, and the
 * catalog can be read before (`handlers/models.ts` and `services/plugin-startup.ts`
 * at v2.4.5). A model the catalog does not name keeps its id as its label and
 * offers no effort.
 */
export function openCodeV2Inventory(listing: string, catalog: readonly OpenCodeCatalogModel[]): OpenCodeModelInventory {
  const { models } = parseOpenCodeModels(listing);
  const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));
  const entries = models.map((id) => ({ id, name: catalogById.get(id)?.name ?? null }));
  const effortLevelsByModel: Record<string, string[]> = {};
  for (const id of models) {
    const variants = catalogById.get(id)?.variants ?? [];
    if (variants.length > 0) effortLevelsByModel[id] = variants;
  }
  return {
    models,
    displayNames: uniqueDisplayNames(entries),
    // None when no model has a variant, which is also what a catalog the plugin
    // never wrote looks like: no level is offered, and none is checked at spawn.
    ...(Object.keys(effortLevelsByModel).length > 0 ? { effortLevelsByModel } : {}),
  };
}

/**
 * Ask OpenCode for its models: `opencode models --verbose` on OpenCode 1,
 * `opencode models --standalone` on OpenCode 2 (`discoverOpenCodeV2Models`).
 * Null when the run fails or lists nothing, which leaves the picker's free-form
 * input.
 */
export async function discoverOpenCodeModels(cliPath: string, cliVersion?: string | null): Promise<OpenCodeModelInventory | null> {
  if (isOpenCodeV2(cliVersion)) return discoverOpenCodeV2Models(cliPath);
  try {
    const output = await readCliOutput(cliPath, await resolveCliTarget(cliPath, true), ['models', '--verbose'], MODELS_TIMEOUT_MS, MODELS_MAX_BUFFER);
    const inventory = parseOpenCodeModels(output);
    return inventory.models.length > 0 ? inventory : null;
  } catch {
    return null;
  }
}

/**
 * OpenCode 2's models, with each one's name and reasoning variants.
 *
 * `opencode models --standalone` prints only `provider/model` ids
 * (`handlers/models.ts` at v2.4.5), with no verbose form. The names and the
 * variants are in OpenCode's catalog, which a plugin reads with
 * `ctx.model.list`. So the run starts in the answer home, the one folder
 * Kangentic already runs OpenCode in for itself, with the activity plugin
 * installed there, and `KANGENTIC_OPENCODE_CATALOG_PATH` puts that plugin in
 * its catalog mode: it writes each model's id, name, variant ids and context
 * size, and nothing else of the catalog, whose entries can carry a provider's
 * credentials. Measured on 2.4.5: the command waits for its plugins before it
 * lists, the run took 1.5 s, and the catalog named every printed model.
 *
 * A CLI in a WSL distro prints its list in the distro and gets no catalog: its
 * plugin would write inside the distro. Its models then show by id, with no
 * effort.
 */
async function discoverOpenCodeV2Models(cliPath: string): Promise<OpenCodeModelInventory | null> {
  try {
    const target = await resolveCliTarget(cliPath, true);
    if (target) {
      const output = await readCliOutput(cliPath, target, ['models', '--standalone'], MODELS_TIMEOUT_MS, MODELS_MAX_BUFFER);
      const inventory = openCodeV2Inventory(output, []);
      return inventory.models.length > 0 ? inventory : null;
    }
    const answerHome = await ensureAnswerHomeDirectory();
    buildHooks(answerHome, true);
    return await withAnswerRunDirectory(async (runDirectory) => {
      const catalogPath = path.join(runDirectory, 'opencode-catalog.json');
      const output = await readCliOutput(cliPath, null, ['models', '--standalone'], MODELS_TIMEOUT_MS, MODELS_MAX_BUFFER, {
        cwd: answerHome,
        env: childProcessEnv({ KANGENTIC_OPENCODE_CATALOG_PATH: catalogPath }),
      });
      // report-ok: no catalog file (the plugin did not load, or OpenCode could not list) leaves the printed ids.
      const catalog = await fs.promises.readFile(catalogPath, 'utf-8').then(parseOpenCodeCatalog, () => []);
      const inventory = openCodeV2Inventory(output, catalog);
      return inventory.models.length > 0 ? inventory : null;
    });
  } catch {
    // report-ok: a list OpenCode could not give (a timeout, no provider) is the free-form input, the same as OpenCode 1's.
    return null;
  }
}

/**
 * Discover OpenCode's model override support: OpenCode 1's TUI lists
 * `-m, --model` in its help (1.18.31).
 *
 * OpenCode 2's root help has no `--model` at all: its TUI takes the model
 * from config, and a V2 spawn sets it there (`buildOpenCodeEnv`). So a V2
 * CLI (`cliVersion`) supports the override without reading its help.
 */
export async function discoverOpenCodeCapabilities(cliPath: string, cliVersion?: string | null): Promise<AgentCapabilities> {
  // A V2 session takes the chosen model's own variant (`sessionEffortFollowsModel`),
  // which discovery lists per model; there is no agent-wide list.
  if (isOpenCodeV2(cliVersion)) return { supportsModelOverride: true, effortLevels: [], sessionEffortFollowsModel: true };
  // Best-effort: try to detect --model flag, but default to false
  let supportsModelOverride = false;
  try {
    const helpText = await readHelpText(cliPath, await resolveCliTarget(cliPath, true));
    supportsModelOverride = /--model\s+<|--model\s+[A-Za-z]|-m\s+<|-m\s+[A-Za-z]/.test(helpText);
  } catch {
    // Help parsing failure - default to false
  }

  return {
    supportsModelOverride,
    // OpenCode has no effort/reasoning levels
    effortLevels: [],
  };
}
