/**
 * Enforces .claude/rules/error-reporting.md: a caught error is reported,
 * rethrown, handed on, or swallowed with a stated reason. A catch that only
 * logs is how handled failures in key features never reached Sentry, so the
 * sites that already did that are counted per file in a shrink-only list, and
 * a new one fails here.
 *
 * The detector lives in helpers/error-reporting-scan.ts; this file runs it over
 * src/main and src/renderer, holds the counts to the list, pins the reporter
 * set to real declarations, and drives the detector over known source so a
 * broken match cannot pass by reporting nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPORTER_FUNCTIONS, scanCatchSites, scanRefusalWraps, scanWarningLevels, type CatchSite } from './helpers/error-reporting-scan';
import { UNREPORTED_CATCH_SITES } from './helpers/error-reporting-unreported-sites';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCAN_ROOTS = ['src/main', 'src/renderer'];

function collectSourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...collectSourceFiles(fullPath));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) found.push(fullPath);
  }
  return found;
}

const relativeOf = (filePath: string): string => path.relative(REPO_ROOT, filePath).replace(/\\/g, '/');
const sourceFiles = SCAN_ROOTS.flatMap((root) => collectSourceFiles(path.join(REPO_ROOT, root)));
const sourceText = new Map(sourceFiles.map((file) => [relativeOf(file), fs.readFileSync(file, 'utf8')]));
const allSites: CatchSite[] = [...sourceText].flatMap(([file, text]) => scanCatchSites(file, text));

const unreportedByFile = new Map<string, CatchSite[]>();
for (const site of allSites) {
  if (site.reported) continue;
  const list = unreportedByFile.get(site.file) ?? [];
  list.push(site);
  unreportedByFile.set(site.file, list);
}

describe('every caught error is reported, rethrown, or swallowed with a reason', () => {
  it('adds no unreported catch site', () => {
    const grown: string[] = [];
    for (const [file, sites] of unreportedByFile) {
      const allowed = UNREPORTED_CATCH_SITES[file] ?? 0;
      if (sites.length > allowed) {
        grown.push(`${file}: ${sites.length} unreported, ${allowed} allowed\n${sites.map((site) => `    line ${site.line} (${site.kind})`).join('\n')}`);
      }
    }
    expect(
      grown,
      'A catch that only logs or swallows keeps a failure out of Sentry. Report it (a chokepoint\n'
        + "reporter, reportHandledError, reportRendererFailure), rethrow it, or mark it\n"
        + '`// report-ok: <reason>` at the catch. See .claude/rules/error-reporting.md.',
    ).toEqual([]);
  });

  it('lowers a count in the list when a site is fixed (the list only shrinks)', () => {
    const stale: string[] = [];
    for (const [file, allowed] of Object.entries(UNREPORTED_CATCH_SITES)) {
      const actual = unreportedByFile.get(file)?.length ?? 0;
      if (actual < allowed) stale.push(`${file}: listed ${allowed}, now ${actual}${sourceText.has(file) ? '' : ' (file gone)'}`);
    }
    expect(stale, 'Lower these counts in tests/unit/helpers/error-reporting-unreported-sites.ts, or drop the entry at 0.').toEqual([]);
  });

  it('still finds the sites it has to (the scan is not vacuous)', () => {
    expect(sourceFiles.length).toBeGreaterThan(1000);
    expect(allSites.length).toBeGreaterThan(2000);
    const reportedIn = new Set(allSites.filter((site) => site.reported).map((site) => site.file));
    for (const file of [
      'src/main/ipc/handlers/task-move.ts',
      'src/main/ipc/handlers/session-resume.ts',
      'src/main/held-messages/held-messages.ts',
      'src/main/pty/host/pty-host-core.ts',
      'src/renderer/stores/board-store/board-hydration-slice.ts',
    ]) {
      expect(reportedIn, file).toContain(file);
    }
  });
});

describe('the reporter set names real reporters', () => {
  const allSource = [...sourceText.values()].join('\n');

  it.each(REPORTER_FUNCTIONS.map((name) => [name]))('%s is declared under src/', (name) => {
    // A function may carry type parameters before its argument list (`function name<Area>(`).
    const declared = new RegExp(`(?:function ${name}\\s*(?:<[^>(]*>)?\\s*\\(|\\b${name}\\s*\\([^)]*\\)\\s*:\\s*[\\w<>| ]+\\s*\\{|\\b${name}\\s*=)`);
    expect(allSource).toMatch(declared);
  });

  it('names every chokepoint reporter *Reporter, which the scan keys on', () => {
    // With or without a type annotation: `const x: ChokepointReporter = create...`
    // is how five of them are declared, and a pattern that wanted `x =` skipped those.
    const bindings = [...allSource.matchAll(/(?:const|let)\s+(\w+)\s*(?::\s*[\w<>'| ,]+)?\s*=\s*createChokepointReporter\(/g)].map((match) => match[1]);
    const calls = [...allSource.matchAll(/=\s*createChokepointReporter\(/g)].length;
    expect(bindings.length).toBeGreaterThan(30);
    // Every `= createChokepointReporter(` is one of the bindings read above, so a
    // declaration shape the pattern cannot read fails here instead of going unchecked.
    expect(bindings.length).toBe(calls);
    expect(bindings.filter((name) => !name.endsWith('Reporter'))).toEqual([]);
  });
});

describe('a caught error is never hidden inside a RefusalError', () => {
  const wraps = [...sourceText].flatMap(([file, text]) => scanRefusalWraps(file, text));

  it('marks every RefusalError that wraps a caught error with why its cause is known', () => {
    const unmarked = wraps.filter((site) => !site.marked).map((site) => `${site.file}:${site.line}`);
    expect(
      unmarked,
      'A RefusalError is skipped before its cause is read, so wrapping a caught error in one hides a\n'
        + 'defect for good. Classify the error first and say so with `// refusal-wrap-ok: <reason>`, or wrap\n'
        + 'it in a plain Error with `cause`. See .claude/rules/error-reporting.md.',
    ).toEqual([]);
    // Not vacuous: the sites this guards are found.
    expect(wraps.length).toBeGreaterThan(0);
  });

  it('finds a wrap in a catch, and only there, and only one that carries a cause', () => {
    const found = (source: string): boolean[] => scanRefusalWraps('probe.ts', source).map((site) => site.marked);
    expect(found('try { work(); } catch (error) { throw new RefusalError("No.", { cause: error }); }')).toEqual([false]);
    expect(found('try { work(); } catch (error) {\n  // refusal-wrap-ok: only an abort reaches here.\n  throw new RefusalError("No.", { cause: error });\n}')).toEqual([true]);
    expect(found('try { work(); } catch (error) { throw new RefusalError("No."); }')).toEqual([]);
    expect(found('if (!project) throw new RefusalError("No project.", { cause: reason });')).toEqual([]);
    expect(found('try { work(); } catch (error) { throw new Error("Failed.", { cause: error }); }')).toEqual([]);
  });
});

describe('a handled report sent as a warning says why no user saw it fail', () => {
  const warnings = [...sourceText].flatMap(([file, text]) => scanWarningLevels(file, text));

  it('marks every warning level with its reason', () => {
    const unmarked = warnings.filter((site) => !site.marked).map((site) => `${site.file}:${site.line}`);
    expect(
      unmarked,
      'A `warning` report gives its Sentry issue medium priority, which emails no one. Use it only when\n'
        + 'the app recovered or the user saw nothing fail, and say why with `// report-warning: <reason>`.\n'
        + 'When unsure, keep `error`. See .claude/rules/error-reporting.md.',
    ).toEqual([]);
  });

  it('finds the warning sites in each file that sends one (not vacuous)', () => {
    const filesWithWarnings = new Set(warnings.map((site) => site.file));
    for (const file of [
      'src/main/accounts/account-report.ts',
      'src/main/boards/sign-in-keep-alive.ts',
      'src/main/browser/browser-pane-driver.ts',
      'src/main/diagnostics/host-memory-census.ts',
      'src/main/git/diff-service.ts',
      'src/main/git/line-count/line-count-client.ts',
      'src/main/git/worktree-manager.ts',
      'src/main/ipc/handlers/git-stats-capture.ts',
      'src/main/pty/agent-launch-report.ts',
      'src/main/pty/history-view-report.ts',
      'src/main/pty/task-reap-failure-report.ts',
      'src/main/transition-engine/resource-cleanup.ts',
    ]) {
      expect(filesWithWarnings, file).toContain(file);
    }
  });

  it('finds a level option, a conditional spread, a table entry and a positional literal', () => {
    const found = (source: string): boolean[] => scanWarningLevels('probe.ts', source).map((site) => site.marked);
    expect(found("probeReporter.report(error, { tags: {}, level: 'warning' });")).toEqual([false]);
    expect(found("probeReporter.report(error, {\n  // report-warning: the retry ran.\n  level: 'warning',\n});")).toEqual([true]);
    // A marker with no reason does not count.
    expect(found("probeReporter.report(error, {\n  // report-warning:\n  level: 'warning',\n});")).toEqual([false]);
    expect(found("probeReporter.report(error, { ...(late ? { level: 'warning' as const } : {}) });")).toEqual([false]);
    expect(found("const TABLE = { late: { level: 'warning' }, never: { level: 'error' } };")).toEqual([false]);
    expect(found("sendHandledFailure('probe', error, {}, {}, undefined, 'warning');")).toEqual([false]);
    expect(found("reportHandledError(error, {}, {}, ['probe'], stage === 'stop' ? 'error' : 'warning');")).toEqual([false]);
    // Other spellings of the same literal: a template with no substitution, a quoted property
    // name, a satisfies wrapper, and a ternary that can reach 'warning'.
    expect(found('probeReporter.report(error, { level: `warning` });')).toEqual([false]);
    expect(found("probeReporter.report(error, { 'level': 'warning' });")).toEqual([false]);
    expect(found("probeReporter.report(error, { level: 'warning' satisfies HandledReportLevel });")).toEqual([false]);
    expect(found("probeReporter.report(error, { level: background ? 'warning' : 'error' });")).toEqual([false]);
    expect(found("probeReporter.report(error, {\n  // report-warning: only the background caller is unseen.\n  level: background ? 'warning' : 'error',\n});")).toEqual([true]);
    // A component file parses as TSX, so JSX around the call does not hide it.
    const componentSource = "export function Probe() {\n  return <button onClick={() => probeReporter.report(error, { level: 'warning' })}>Go</button>;\n}\n";
    expect(scanWarningLevels('probe.tsx', componentSource).map((site) => site.marked)).toEqual([false]);
    // Not a site: an error level, a level held in a variable, and a breadcrumb's level.
    expect(found("probeReporter.report(error, { level: 'error' });")).toEqual([]);
    expect(found('reportHandledError(error, {}, {}, undefined, level);')).toEqual([]);
    expect(found("Sentry.addBreadcrumb({ category: 'relay', level: opened ? 'info' : 'warning' });")).toEqual([]);
    // Not a site: a warning literal that is no reporter's argument.
    expect(found("showToast('Saved', 'warning');")).toEqual([]);
  });
});

describe('the catch-site detector', () => {
  const scan = (source: string): boolean[] => scanCatchSites('probe.ts', source).map((site) => site.reported);

  it('counts a swallow as unreported, in a catch clause and a .catch callback', () => {
    expect(scan('try { work(); } catch (error) { console.warn(error); }')).toEqual([false]);
    expect(scan('work().catch(() => {});')).toEqual([false]);
    expect(scan('work().catch(() => undefined);')).toEqual([false]);
    expect(scan('work().catch(console.error);')).toEqual([false]);
  });

  it('passes a rethrow, a hand-on, a reporter and a worker relay', () => {
    expect(scan('try { work(); } catch (error) { throw new Error("wrapped", { cause: error }); }')).toEqual([true]);
    expect(scan('new Promise((resolve, reject) => { try { work(); } catch (error) { reject(error); } });')).toEqual([true]);
    expect(scan('work().catch((error) => Promise.reject(error));')).toEqual([true]);
    expect(scan('try { work(); } catch (error) { reportHandledError(error, {}); }')).toEqual([true]);
    expect(scan('work().catch((error) => taskMoveReporter.report(error));')).toEqual([true]);
    expect(scan('try { work(); } catch (error) { this.handledErrors.report("root_pin", error); }')).toEqual([true]);
    expect(scan('try { work(); } catch (error) { post({ type: "handledError", code: "x" }); }')).toEqual([true]);
    expect(scan('work().catch(reportRendererFailure);')).toEqual([true]);
  });

  it('does not pass a reporter it would not run, or a report method on anything else', () => {
    expect(scan('try { work(); } catch (error) { setTimeout(() => reportHandledError(error, {}), 0); }')).toEqual([false]);
    expect(scan('try { work(); } catch (error) { progress.report(error); }')).toEqual([false]);
    expect(scan('try { work(); } catch (error) { markReported(error); }')).toEqual([false]);
    expect(scan('try { work(); } catch (error) { reportTitleOf(error); }')).toEqual([false]);
  });

  it('passes a report-ok marker with a reason, and only with one', () => {
    expect(scan('try { work(); } catch {\n  // report-ok: a missing file is the normal first run.\n  return null;\n}')).toEqual([true]);
    expect(scan('try { work(); } catch { /* report-ok: optional probe */ }')).toEqual([true]);
    expect(scan('// report-ok: the load event reports it.\nwork().catch(() => undefined);')).toEqual([true]);
    expect(scan('try { work(); } catch {\n  // report-ok:\n  return null;\n}')).toEqual([false]);
  });

  it('counts the rejection handler of a two-argument .then as a catch by another spelling', () => {
    const kinds = (source: string): string[] => scanCatchSites('probe.ts', source).map((site) => `${site.kind}:${site.reported}`);
    expect(kinds('work().then(done, () => undefined);')).toEqual(['.then:false']);
    expect(kinds('work().then(done, (error) => console.warn(error));')).toEqual(['.then:false']);
    expect(kinds('work().then(done, done);')).toEqual(['.then:false']);
    // Handed on, reported, or marked.
    expect(kinds('new Promise((resolve, reject) => { work().then(resolve, reject); });')).toEqual(['.then:true']);
    expect(kinds('work().then(done, (error) => taskMoveReporter.report(error));')).toEqual(['.then:true']);
    expect(kinds('work().then(done, reportRendererFailure);')).toEqual(['.then:true']);
    expect(kinds('// report-ok: the quit goes on whether the drain settled or failed.\ndrain.then(quit, quit);')).toEqual(['.then:true']);
    expect(kinds('work().then(\n  done,\n  // report-ok: a missing file is the normal first run.\n  () => null,\n);')).toEqual(['.then:true']);
    // No handler at all is not a site.
    expect(kinds('work().then(done);')).toEqual([]);
    expect(kinds('work().then(done, undefined);')).toEqual([]);
    expect(kinds('work().then(undefined, null);')).toEqual([]);
  });

  it('reads TSX', () => {
    const sites = scanCatchSites('probe.tsx', 'const view = <div onClick={() => { try { work(); } catch {} }} />;');
    expect(sites.map((site) => site.reported)).toEqual([false]);
  });
});
