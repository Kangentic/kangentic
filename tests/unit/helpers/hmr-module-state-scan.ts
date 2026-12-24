import ts from 'typescript';
import { hasOptOutMarker } from './opt-out-marker';

/**
 * Finds module state a hot update would reset or split (Pattern A in
 * `.claude/rules/hmr-patterns.md`).
 *
 * Vite calls an `import.meta.hot.dispose` callback only for the module that
 * accepts an update. A module re-evaluated on the way to an importer's boundary
 * gets no call, so a value it saves only there starts over in the new copy while
 * whatever still holds the old copy goes on using the old value. The scan
 * therefore counts a dispose stash as preservation only in a module that calls
 * `import.meta.hot.accept` itself.
 */
export interface HmrStateFinding {
  /** 1-based line of the declaration or the dispose call. */
  line: number;
  problem: string;
}

const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);
/** Nothing to keep until the first write, so a declaration with one of these is not flagged. */
const TRIVIAL_INITIALIZERS = new Set(['null', 'undefined', 'true', 'false']);

const SHARE_IT = 'keep it in sharedModuleState (stores/hmr-store-pin.ts), or mark it "// hmr-safe: <reason>"';

/** True for `import.meta.hot.<method>(...)`, with or without `?.`. */
function isHotCall(node: ts.Node, method: string): node is ts.CallExpression {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === method
    && node.expression.expression.getText() === 'import.meta.hot';
}

function someNode(root: ts.Node, matches: (node: ts.Node) => boolean): boolean {
  if (matches(root)) return true;
  return ts.forEachChild(root, (child) => someNode(child, matches) || undefined) ?? false;
}

/** `someNode`, without the bodies of functions, which do not run when the module is evaluated. */
function evaluatedNode(root: ts.Node, matches: (node: ts.Node) => boolean): boolean {
  if (ts.isFunctionLike(root)) return false;
  if (matches(root)) return true;
  return ts.forEachChild(root, (child) => evaluatedNode(child, matches) || undefined) ?? false;
}

/** True for the `name` in `something.name` and in `{ name: value }`, which refer to no variable. */
function isPropertyName(node: ts.Identifier): boolean {
  const { parent } = node;
  return (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
}

function collectNodes<Found extends ts.Node>(root: ts.Node, matches: (node: ts.Node) => node is Found): Found[] {
  const found: Found[] = [];
  const visit = (node: ts.Node): void => {
    if (matches(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function mentions(root: ts.Node, name: string): boolean {
  return someNode(root, (node) => ts.isIdentifier(node) && node.text === name);
}

/** The names a module writes into its own hot data by reference: `import.meta.hot.data.key = name`. */
function namesWrittenToHotData(sourceFile: ts.SourceFile): Set<string> {
  const written = new Set<string>();
  const assignments = collectNodes(sourceFile, ts.isBinaryExpression);
  for (const assignment of assignments) {
    if (assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    if (!ts.isPropertyAccessExpression(assignment.left) || !ts.isIdentifier(assignment.right)) continue;
    if (/^import\.meta\.hot\??\.data$/.test(assignment.left.expression.getText())) written.add(assignment.right.text);
  }
  return written;
}

/**
 * `flagEveryLet` also flags a module-scope `let` that has nothing to do with hot
 * data, which holds under the directories whose module state outlives a view.
 */
export function findUnsharedHmrState(source: string, fileName: string, options: { flagEveryLet: boolean }): HmrStateFinding[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const lines = source.split('\n');
  const findings: HmrStateFinding[] = [];
  const report = (node: ts.Node, problem: string): void => {
    const lineIndex = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
    if (hasOptOutMarker(lines, lineIndex, 'hmr-safe')) return;
    findings.push({ line: lineIndex + 1, problem });
  };

  const selfAccepts = someNode(sourceFile, (node) => isHotCall(node, 'accept'));
  const disposeCalls = collectNodes(sourceFile, (node): node is ts.CallExpression => isHotCall(node, 'dispose'));
  if (!selfAccepts) {
    for (const call of disposeCalls) {
      report(call, 'import.meta.hot.dispose in a module that never calls import.meta.hot.accept, so Vite never runs it when an '
        + 'importer accepts the update; share state through sharedModuleState, and undo a listener or a timer at the top of the '
        + 'next evaluation');
    }
  }
  const survivesInDispose = (name: string): boolean => selfAccepts && disposeCalls.some((call) => mentions(call, name));

  const writtenByReference = namesWrittenToHotData(sourceFile);
  /** Names bound to a value that came out of hot data, so `preservedX ?? new Map()` reads as one step from it. */
  const hotNames = new Set<string>();
  const readsHotData = (root: ts.Node): boolean => evaluatedNode(root, (node) =>
    (ts.isMetaProperty(node) && /^import\.meta\.hot\b/.test(node.parent.getText()))
    || (ts.isIdentifier(node) && hotNames.has(node.text) && !isPropertyName(node)));

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isLet = (statement.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Let;
    for (const declaration of statement.declarationList.declarations) {
      const { initializer } = declaration;
      if (!initializer || !ts.isIdentifier(declaration.name)) continue;
      const name = declaration.name.text;
      const fromHotData = readsHotData(initializer);

      if (isLet) {
        if (!fromHotData && (!options.flagEveryLet || TRIVIAL_INITIALIZERS.has(initializer.getText()))) continue;
        if (!survivesInDispose(name)) {
          report(statement, `let ${name} has a copy of its own in every evaluation of this module; ${SHARE_IT}`);
        }
        continue;
      }

      if (!fromHotData) continue;
      hotNames.add(name);
      if (ts.isCallExpression(initializer) && initializer.expression.getText() === 'sharedModuleState') continue;
      const buildsItsOwn = evaluatedNode(initializer, (node) =>
        ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)
        || (ts.isNewExpression(node) && COLLECTIONS.has(node.expression.getText())));
      if (!buildsItsOwn || writtenByReference.has(name) || survivesInDispose(name)) continue;
      report(statement, `const ${name} reads hot data but never writes what it builds back to it; ${SHARE_IT}`);
    }
  }
  return findings.sort((first, second) => first.line - second.line);
}
