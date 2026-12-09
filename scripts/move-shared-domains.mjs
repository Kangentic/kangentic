#!/usr/bin/env node
/**
 * Moves the flat src/shared/ files into their domain folders, and the one-sided ones out to
 * src/main or src/renderer, from the table in scripts/shared-domain-moves.json.
 *
 * Usage: node scripts/move-shared-domains.mjs [--dry-run]
 *
 * Three passes, in this order:
 *   1. Specifiers. Every relative module specifier in a tracked .ts/.tsx/.js/.mjs/.cjs/.mts file
 *      (import, export from, import(), import type, require, vi.mock and friends) is resolved
 *      against the tree as it stands. When the file it names moves, or the importing file itself
 *      moves, the specifier is rewritten relative to the importing file's new home.
 *   2. Text. Every tracked text file has `src/shared/<old>` replaced with the new path, with or
 *      without the extension. Captured data (replay fixtures, the i18n bake-off sample) and
 *      history (CHANGELOG files, docs/log.md and the code review fan-out audit, which
 *      docs-path-citations.test.ts skips for the same reason) are left alone, because they record
 *      what really happened. An extensionless mention of a stem that is now also a folder name
 *      (`src/shared/pop-out`, `src/shared/keybindings`) is left alone too, since it may name the
 *      folder.
 *   3. Moves. `git mv` for each row whose old file still exists, so history follows each file.
 *
 * It is idempotent. On a tree that already moved, pass 3 finds nothing to move and passes 1 and 2
 * only touch imports and text that still name an old path. A branch that rebased over the sweep
 * runs it once to fix the old-path imports it added.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_FILE = path.join(REPO_ROOT, 'scripts', 'shared-domain-moves.json');
const DRY_RUN = process.argv.includes('--dry-run');

const SPECIFIER_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts']);
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.json', '.js', '.mjs', '/index.ts', '/index.tsx'];
const TEXT_EXCLUDED = [
  /^tests\/fixtures\/replay\//,
  /^scripts\/i18n\/bake-off\/sample\.json$/,
  /(^|\/)CHANGELOG[^/]*\.md$/i,
  /^docs\/log\.md$/,
  /^docs\/audits\/code-review-fanout-audit\.md$/,
  /^scripts\/shared-domain-moves\.json$/,
  /^scripts\/move-shared-domains\.mjs$/,
];
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.icns', '.webp', '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.wav', '.webm', '.zip', '.gz', '.onnx', '.bin', '.node', '.exe', '.dll', '.pdf', '.db']);
const VITEST_PATH_METHODS = new Set(['mock', 'doMock', 'unmock', 'doUnmock', 'importActual', 'importMock']);

function toAbsolute(repoPath) {
  return path.join(REPO_ROOT, ...repoPath.split('/'));
}

function readMoves() {
  const table = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
  const moves = new Map();
  for (const [oldPath, newPath] of Object.entries(table)) {
    if (oldPath !== newPath) moves.set(oldPath, newPath);
  }
  return moves;
}

function trackedFiles() {
  const output = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return output.split('\0').filter((file) => file.length > 0);
}

/** Where a tracked file lives once every move has run. */
function finalPathOf(repoPath, moves) {
  return moves.get(repoPath) ?? repoPath;
}

/**
 * The file a relative specifier names, as a repo path, or null when it names nothing in the tree
 * and nothing in the table. An old path from the table counts even after its file moved, which is
 * what lets a rebased branch's stale import be fixed.
 */
function resolveSpecifier(importerRepoPath, specifier, moves) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(importerRepoPath), specifier));
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    if (moves.has(candidate)) return candidate;
  }
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = base + suffix;
    if (fs.existsSync(toAbsolute(candidate)) && fs.statSync(toAbsolute(candidate)).isFile()) return candidate;
  }
  return null;
}

function rewriteSpecifier(importerRepoPath, importerFinalPath, specifier, moves) {
  const queryIndex = specifier.indexOf('?');
  const bareSpecifier = queryIndex === -1 ? specifier : specifier.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : specifier.slice(queryIndex);
  const target = resolveSpecifier(importerRepoPath, bareSpecifier, moves);
  if (target === null) return null;
  const targetFinal = finalPathOf(target, moves);
  if (targetFinal === target && importerFinalPath === importerRepoPath) return null;

  const keepsExtension = /\.(tsx?|json|m?js|cjs)$/.test(bareSpecifier);
  let targetForSpecifier = targetFinal;
  if (!keepsExtension) {
    targetForSpecifier = targetForSpecifier.replace(/\.(tsx?|json|m?js)$/, '');
    // A specifier that named a folder (resolved through its index file) keeps naming the folder.
    if (!/\/index$/.test(bareSpecifier)) targetForSpecifier = targetForSpecifier.replace(/\/index$/, '');
  }
  let relative = path.posix.relative(path.posix.dirname(importerFinalPath), targetForSpecifier);
  if (!relative.startsWith('.')) relative = './' + relative;
  const rewritten = relative + query;
  return rewritten === specifier ? null : rewritten;
}

/** Every string literal that names a module: import/export from, import(), import type, require, vi.*. */
function collectSpecifierLiterals(sourceFile) {
  const literals = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      literals.push(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      literals.push(node.argument.literal);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      const isVitestPath = ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression) && callee.expression.text === 'vi'
        && VITEST_PATH_METHODS.has(callee.name.text);
      if (isDynamicImport || isRequire || isVitestPath) literals.push(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return literals;
}

function scriptKindOf(repoPath) {
  if (repoPath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (/\.(ts|mts|cts)$/.test(repoPath)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function rewriteSpecifiers(repoPath, text, moves) {
  const sourceFile = ts.createSourceFile(repoPath, text, ts.ScriptTarget.Latest, false, scriptKindOf(repoPath));
  const importerFinalPath = finalPathOf(repoPath, moves);
  const edits = [];
  for (const literal of collectSpecifierLiterals(sourceFile)) {
    if (!literal.text.startsWith('.')) continue;
    const rewritten = rewriteSpecifier(repoPath, importerFinalPath, literal.text, moves);
    if (rewritten === null) continue;
    const start = literal.getStart(sourceFile) + 1;
    edits.push({ start, end: start + literal.text.length, replacement: rewritten });
  }
  if (edits.length === 0) return text;
  edits.sort((left, right) => right.start - left.start);
  let result = text;
  for (const edit of edits) result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
  return result;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * One alternation over every old path, longest stem first, so `workflow-route-rule` wins over
 * `workflow-route`. The lookahead stops a stem from matching the front of a longer name or a
 * folder (`pop-out` in `pop-out-arg` or `pop-out/pop-out`).
 */
function buildTextPattern(moves) {
  const stems = [...moves.keys()].map((oldPath) => oldPath.replace(/\.(ts|json)$/, ''));
  stems.sort((left, right) => right.length - left.length);
  return new RegExp(`(${stems.map(escapeRegExp).join('|')})(\\.ts|\\.json)?(?![A-Za-z0-9_\\-/])`, 'g');
}

/** Old stems that are now also a folder (`src/shared/pop-out` holds `pop-out/pop-out.ts`). */
function stemsThatAreFolders(moves) {
  const stems = new Set();
  for (const oldPath of moves.keys()) {
    const stem = oldPath.replace(/\.(ts|json)$/, '');
    if ([...moves.values()].some((newPath) => newPath.startsWith(`${stem}/`))) stems.add(stem);
  }
  return stems;
}

function rewriteText(text, moves, pattern, folderStems) {
  const byStem = new Map([...moves].map(([oldPath, newPath]) => [oldPath.replace(/\.(ts|json)$/, ''), { oldPath, newPath }]));
  return text.replace(pattern, (match, stem, extension) => {
    const entry = byStem.get(stem);
    if (entry === undefined) return match;
    if (extension === undefined && entry.oldPath.endsWith('.json')) return match;
    // Without an extension, `src/shared/pop-out` may already name the new folder. A rerun leaves it.
    if (extension === undefined && folderStems.has(stem)) return match;
    if (extension !== undefined && !entry.oldPath.endsWith(extension)) return match;
    return extension === undefined ? entry.newPath.replace(/\.(ts|json)$/, '') : entry.newPath;
  });
}

function isTextFile(repoPath) {
  return !BINARY_EXTENSIONS.has(path.extname(repoPath).toLowerCase());
}

function main() {
  const moves = readMoves();
  for (const [oldPath, newPath] of moves) {
    if (fs.existsSync(toAbsolute(oldPath)) && fs.existsSync(toAbsolute(newPath))) {
      throw new Error(`Both ${oldPath} and ${newPath} exist. Resolve that by hand before running this.`);
    }
  }

  const pattern = buildTextPattern(moves);
  const folderStems = stemsThatAreFolders(moves);
  let specifierFiles = 0;
  let textFiles = 0;
  for (const repoPath of trackedFiles()) {
    const absolutePath = toAbsolute(repoPath);
    if (!fs.existsSync(absolutePath) || !isTextFile(repoPath)) continue;
    const original = fs.readFileSync(absolutePath, 'utf8');
    let updated = original;
    if (SPECIFIER_EXTENSIONS.has(path.extname(repoPath))) {
      const withSpecifiers = rewriteSpecifiers(repoPath, updated, moves);
      if (withSpecifiers !== updated) specifierFiles += 1;
      updated = withSpecifiers;
    }
    if (!TEXT_EXCLUDED.some((excluded) => excluded.test(repoPath))) {
      const withText = rewriteText(updated, moves, pattern, folderStems);
      if (withText !== updated) textFiles += 1;
      updated = withText;
    }
    if (updated !== original && !DRY_RUN) fs.writeFileSync(absolutePath, updated); // sync-write-ok: one-shot dev codemod, not app code
  }

  let moved = 0;
  for (const [oldPath, newPath] of moves) {
    if (!fs.existsSync(toAbsolute(oldPath))) continue;
    moved += 1;
    if (DRY_RUN) continue;
    fs.mkdirSync(path.dirname(toAbsolute(newPath)), { recursive: true });
    execFileSync('git', ['mv', oldPath, newPath], { cwd: REPO_ROOT, stdio: 'inherit' });
  }

  const mode = DRY_RUN ? ' (dry run, nothing written)' : '';
  console.log(`[move-shared-domains] specifiers rewritten in ${specifierFiles} files, text in ${textFiles} files, ${moved} files moved${mode}.`);
}

main();
