/**
 * Evaluates a renderer module the way a hot update does, more than once against
 * one `import.meta.hot`.
 *
 * vitest leaves `import.meta.hot` undefined and evaluates a module once, so a
 * plain import cannot show what a second evaluation shares with the first. This
 * transpiles the real source file, gives it a hot context, and runs it as many
 * times as the test asks. What it imports is loaded through vitest once, so
 * every evaluation gets the same instances, as Vite hands an updated module the
 * imports that did not change.
 *
 * `dispose` callbacks are recorded and never called. Vite's client calls a
 * disposer only for the module that ACCEPTS the update, and a module that is
 * re-evaluated on the way to an importer's boundary gets no call. A test that
 * wants the accepted path calls the recorded one itself.
 */
import fs from 'node:fs';
import path from 'node:path';
import { transform } from 'esbuild';

const REPO_ROOT = path.resolve(__dirname, '../../..');

export interface HotModule<Exports> {
  /** `import.meta.hot.data`, which Vite keeps for the module's path across evaluations. */
  data: Record<string, unknown>;
  /** Every callback handed to `import.meta.hot.dispose`, in order. */
  disposers: ((data: Record<string, unknown>) => void)[];
  /** Runs the module body again and returns that evaluation's own exports. */
  evaluate: () => Exports;
}

function resolveRelative(fromFile: string, specifier: string): string {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
  const found = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  if (!found) throw new Error(`hot-module: cannot resolve ${specifier} from ${fromFile}`);
  return found;
}

/**
 * `repoRelativePath` is a renderer `.ts` file, such as `src/renderer/stores/project-cache.ts`.
 * `importStubs` stands in for an import only Vite can resolve, such as a `?worker` one. It is keyed
 * by the specifier as the module writes it.
 */
export async function loadHotModule<Exports>(
  repoRelativePath: string,
  importStubs: Record<string, unknown> = {},
): Promise<HotModule<Exports>> {
  const file = path.join(REPO_ROOT, repoRelativePath);
  const { code } = await transform(fs.readFileSync(file, 'utf-8'), {
    loader: 'ts',
    format: 'cjs',
    target: 'node22',
    define: { 'import.meta.hot': '__hot', __KANGENTIC_DEV__: 'false' },
  });

  const imports = new Map<string, unknown>(Object.entries(importStubs));
  for (const [, specifier] of code.matchAll(/\brequire\("([^"]+)"\)/g)) {
    if (imports.has(specifier)) continue;
    // Through vitest's own import, so a test's `vi.mock` applies here too.
    imports.set(specifier, await import(specifier.startsWith('.') ? resolveRelative(file, specifier) : specifier));
  }

  const data: Record<string, unknown> = {};
  const disposers: HotModule<Exports>['disposers'] = [];
  const hot = {
    data,
    dispose: (callback: (data: Record<string, unknown>) => void) => { disposers.push(callback); },
    accept: () => {},
    invalidate: () => {},
    on: () => {},
  };
  const run = new Function('module', 'exports', 'require', '__hot', code);

  return {
    data,
    disposers,
    evaluate: () => {
      const moduleObject: { exports: unknown } = { exports: {} };
      run(moduleObject, moduleObject.exports, (specifier: string) => imports.get(specifier), hot);
      return moduleObject.exports as Exports;
    },
  };
}

/** Two evaluations of one module, as before and after a hot update that re-runs it. */
export async function evaluateTwice<Exports>(
  repoRelativePath: string,
  importStubs?: Record<string, unknown>,
): Promise<{ first: Exports; second: Exports }> {
  const hotModule = await loadHotModule<Exports>(repoRelativePath, importStubs);
  return { first: hotModule.evaluate(), second: hotModule.evaluate() };
}
