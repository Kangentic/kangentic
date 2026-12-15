import { v4 as uuidv4 } from 'uuid';
import type { AppConfig, ExternalSource, ImportSource } from '../../../shared/types';
import type { ConfigManager } from '../../config/config-manager';

/** The project's config.json: its settings overrides, and the saved sources beside them. */
type ProjectImportConfig = Partial<AppConfig> & { importSources?: ImportSource[] };

/** URL parser contract. Each adapter registers one via registerSourceUrlParser(). */
export interface SourceUrlParser {
  parse: (url: string) => { repository: string };
  buildLabel: (repository: string) => string;
}

const urlParsers = new Map<ExternalSource, SourceUrlParser>();

/** Register a URL parser for an ExternalSource. Called once per adapter at load time. */
export function registerSourceUrlParser(source: ExternalSource, parser: SourceUrlParser): void {
  urlParsers.set(source, parser);
}

/** Parse a URL for a specific source type, returning the repository identifier. */
export function parseUrlForSource(source: ExternalSource, url: string): { repository: string } {
  const trimmed = url.trim().replace(/\/+$/, '');
  const parser = urlParsers.get(source);
  if (!parser) {
    throw new Error(`Unsupported source type: ${source}`);
  }
  return parser.parse(trimmed);
}

/**
 * Persists saved import sources in the project's .kangentic/config.json file
 * under the `importSources` key.
 *
 * Project settings are in the same file, so every read and write goes through
 * `ConfigManager`. It can hold a setting that is not on disk yet, which a store
 * reading the file itself would write over.
 */
export class ImportSourceStore {
  constructor(
    private readonly projectPath: string,
    private readonly configManager: Pick<ConfigManager, 'loadProjectOverrides' | 'saveProjectOverrides'>,
  ) {}

  list(): ImportSource[] {
    return this.readSources();
  }

  /**
   * Save a source, or return the one already saved for the same repository.
   * `prepared` carries what a validating provider (`BoardAdapter.prepareSource`)
   * resolved: the label it read from the remote, a repository it completed
   * (typed JQL gains its site), and what the source names for its subtitle.
   * `taskLabel` is the Label the add form held; a source already saved keeps its own.
   * `name` is the name the form asked for (a Script source), which no parser can make.
   */
  add(
    source: ExternalSource,
    url: string,
    prepared?: { label: string; repository: string; scopeKind?: ImportSource['scopeKind']; host?: string },
    taskLabel?: string,
    name?: string,
  ): ImportSource {
    const config = this.readConfig();
    const sources = this.readSources(config);

    const repository = prepared?.repository ?? parseUrlForSource(source, url).repository;

    const existing = sources.find(
      (existingSource) => existingSource.source === source && existingSource.repository === repository,
    );
    if (existing) {
      return existing;
    }

    const parser = urlParsers.get(source);
    const fallbackLabel = parser ? parser.buildLabel(repository) : repository;
    const trimmedTaskLabel = taskLabel?.trim() ?? '';
    const newSource: ImportSource = {
      id: uuidv4(),
      source,
      label: name?.trim() || prepared?.label.trim() || fallbackLabel,
      repository,
      url,
      createdAt: new Date().toISOString(),
      ...(prepared?.scopeKind ? { scopeKind: prepared.scopeKind } : {}),
      ...(prepared?.host ? { host: prepared.host } : {}),
      ...(trimmedTaskLabel ? { taskLabel: trimmedTaskLabel } : {}),
    };

    sources.push(newSource);
    this.writeConfig({ ...config, importSources: sources });
    return newSource;
  }

  remove(id: string): void {
    const config = this.readConfig();
    const sources = this.readSources(config);
    const filtered = sources.filter((source) => source.id !== id);
    this.writeConfig({ ...config, importSources: filtered });
  }

  /** Patch the display label for an existing source. Used by providers that
   * can lazily resolve a nicer name (e.g. Asana project GID -> project name). */
  updateLabel(id: string, newLabel: string): ImportSource | null {
    const trimmed = newLabel.trim();
    if (trimmed.length === 0) return null;
    const config = this.readConfig();
    const sources = this.readSources(config);
    const index = sources.findIndex((source) => source.id === id);
    if (index < 0) return null;
    const updated: ImportSource = { ...sources[index], label: trimmed };
    sources[index] = updated;
    this.writeConfig({ ...config, importSources: sources });
    return updated;
  }

  /**
   * Set or clear a saved source's Label, the label every item it imports gets.
   * An empty or blank `taskLabel` removes it. A non-blank `name` renames the
   * source; imported items are matched by its repository, so a rename never
   * imports them again. Null when no source has `id`.
   */
  update(id: string, changes: { taskLabel: string; name?: string }): ImportSource | null {
    const config = this.readConfig();
    const sources = this.readSources(config);
    const index = sources.findIndex((source) => source.id === id);
    if (index < 0) return null;
    const updated: ImportSource = { ...sources[index] };
    const trimmedName = changes.name?.trim() ?? '';
    if (trimmedName) updated.label = trimmedName;
    const trimmedTaskLabel = changes.taskLabel.trim();
    if (trimmedTaskLabel) updated.taskLabel = trimmedTaskLabel;
    else delete updated.taskLabel;
    sources[index] = updated;
    this.writeConfig({ ...config, importSources: sources });
    return updated;
  }

  /**
   * The saved sources this build can import from. A source whose type was
   * removed (Repository folder, which a Script source replaced) is dropped
   * here, and the next write leaves it out of the file.
   */
  private readSources(config: ProjectImportConfig = this.readConfig()): ImportSource[] {
    const sources = Array.isArray(config.importSources) ? config.importSources : [];
    return sources.filter((source) => urlParsers.has(source.source));
  }

  private readConfig(): ProjectImportConfig {
    return this.configManager.loadProjectOverrides(this.projectPath) ?? {};
  }

  /**
   * Degrades rather than throws: an unwritable project directory must not
   * reject the add/remove/updateLabel call the renderer is waiting on. The
   * change is then served from memory, and the shared write-failure-notice
   * latch tells the user once (see safe-write.ts).
   */
  private writeConfig(config: ProjectImportConfig): void {
    this.configManager.saveProjectOverrides(this.projectPath, config);
  }
}
