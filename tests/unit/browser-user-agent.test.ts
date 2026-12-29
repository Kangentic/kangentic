import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import { dropElectronTokenAppWide, stripElectronToken } from '../../src/main/browser/browser-user-agent';

/**
 * The Browser pane's user agent (decision 41 in docs/architecture/embedded-browser/decision-log.md).
 *
 * The `Electron/` token is what some web application firewalls reject: measured
 * with curl against such a host, a user agent carrying it got an HTML block page
 * and the same one without it got the CSS.
 *
 * It has to come out app-wide. Taken out per Session and per page, a shared or
 * service worker still reported it, and Cloudflare Turnstile refused a person's
 * click. These pin the string and the one place it is set. That every kind of
 * worker agrees with its page needs a real guest: browser-popup-window.spec.ts.
 */

// The pane's default user agent as reported from a live Windows build.
const PANE_DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Kangentic/0.43.0 Chrome/146.0.7680.216 Electron/41.10.7 Safari/537.36';
const PANE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Kangentic/0.43.0 Chrome/146.0.7680.216 Safari/537.36';

const REPO_ROOT = path.resolve(__dirname, '../..');
const MAIN_ROOT = path.join(REPO_ROOT, 'src', 'main');

function parse(filePath: string, text = fs.readFileSync(filePath, 'utf8')): ts.SourceFile {
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
}

/** Every `<something>.setUserAgent(...)` call in a file, as `line: text`. Comments are not calls. */
function userAgentOverrides(sourceFile: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'setUserAgent'
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      found.push(`${line + 1}: ${node.getText(sourceFile)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

describe('stripElectronToken', () => {
  it('removes the Electron token and keeps every other token', () => {
    expect(stripElectronToken(PANE_DEFAULT_USER_AGENT)).toBe(PANE_USER_AGENT);
  });

  it('leaves a user agent with no Electron token unchanged', () => {
    const chrome =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
    expect(stripElectronToken(chrome)).toBe(chrome);
  });
});

describe('the app-wide user agent', () => {
  it('replaces the string every session and worker starts from', () => {
    const electronApp = { userAgentFallback: PANE_DEFAULT_USER_AGENT };
    dropElectronTokenAppWide(electronApp);
    expect(electronApp.userAgentFallback).toBe(PANE_USER_AGENT);
  });

  it('is set at module load in index.ts, before the app is ready', () => {
    const sourceFile = parse(path.join(MAIN_ROOT, 'index.ts'));
    const topLevelCalls = sourceFile.statements
      .filter(ts.isExpressionStatement)
      .map((statement) => statement.expression.getText(sourceFile));
    expect(
      topLevelCalls,
      'src/main/index.ts must call dropElectronTokenAppWide(app) as a top-level statement. Inside whenReady, or behind a condition, a session made earlier keeps the Electron/ token.',
    ).toContain('dropElectronTokenAppWide(app)');
  });

  it('is never overridden on a Session or a page, whose workers would not follow', () => {
    expect(
      userAgentOverrides(ts.createSourceFile('sample.ts', '// a.setUserAgent(x)\nguest.session.setUserAgent(value);', ts.ScriptTarget.Latest, true)),
      'the scan must see a call and skip a comment',
    ).toHaveLength(1);

    const offenders = fs
      .readdirSync(MAIN_ROOT, { recursive: true, encoding: 'utf8' })
      .filter((relativePath) => relativePath.endsWith('.ts'))
      .flatMap((relativePath) => {
        const filePath = path.join(MAIN_ROOT, relativePath);
        const text = fs.readFileSync(filePath, 'utf8');
        // Parsing every file under src/main took most of the test's time limit.
        if (!text.includes('setUserAgent')) return [];
        return userAgentOverrides(parse(filePath, text)).map((call) => `${relativePath}:${call}`);
      });
    expect(
      offenders,
      'setUserAgent reaches the page and its requests but not its shared and service workers, so a site sees two user agents and Cloudflare Turnstile refuses the person. Change the app-wide string instead (decision 41).',
    ).toEqual([]);
  });
});
