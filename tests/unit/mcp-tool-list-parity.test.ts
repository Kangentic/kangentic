/**
 * MCP tool-list parity guard (see .claude/rules/mcp-tool-list-parity.md).
 *
 * The Kangentic MCP server registers its tools across the `*-tools.ts` files in
 * src/main/agent/mcp-http/. Two human-facing surfaces enumerate those tools:
 * the Settings -> MCP Server "Available Tools" list (McpServerTab.tsx) and
 * the docs/integrations/mcp-server/ concepts. Both used to hardcode their own copy and drifted - the
 * panel listed 10 of 46 registered tools, missing the whole browser and backlog
 * families.
 *
 * src/renderer/components/settings/mcp-tool-manifest.ts is now the one list both surfaces read. This
 * test (pure source analysis, runs in CI) makes drift unmergeable by asserting:
 *   (a) every registered tool has a manifest entry (a new tool fails until listed);
 *   (b) every manifest entry names a real registered tool (a renamed/removed
 *       tool fails until the manifest is updated);
 *   (c) every manifest tool has a heading in one of the docs/integrations/mcp-server/
 *       concepts, which together are the exhaustive reference.
 *
 * The dev-only kangentic_devtools_* tools live under src/devtools/, OUTSIDE the
 * scanned glob, so they are intentionally not in scope. Within scope, every
 * registered tool is enumerated in the panel and the docs; the diagnostics group
 * (diagnostics + query_db) simply renders last under its own header.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MCP_TOOL_MANIFEST } from '../../src/renderer/components/settings/mcp-tool-manifest';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from '../../src/main/agent/mcp-http/annotations';

const REPO_ROOT = path.resolve(__dirname, '../..');
const MCP_HTTP_DIR = path.join(REPO_ROOT, 'src/main/agent/mcp-http');
const DOCS_DIR = path.join(REPO_ROOT, 'docs/integrations/mcp-server');

/** Every MCP concept's text. The folder's index.md only links concepts, so it never holds a tool heading. */
function readMcpDocs(): string {
  return fs
    .readdirSync(DOCS_DIR)
    .filter((name) => name.endsWith('.md') && name !== 'index.md')
    .map((name) => fs.readFileSync(path.join(DOCS_DIR, name), 'utf-8'))
    .join('\n');
}

/** The shipped registration files. Glob by suffix so a brand-new `<x>-tools.ts` is auto-covered. */
function collectToolFiles(): string[] {
  return fs
    .readdirSync(MCP_HTTP_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('-tools.ts'))
    .map((entry) => path.join(MCP_HTTP_DIR, entry.name));
}

const SHARED_ANNOTATION_TOKENS = ['READ_ONLY_ANNOTATIONS', 'MUTATING_ANNOTATIONS'] as const;
type SharedAnnotationToken = (typeof SHARED_ANNOTATION_TOKENS)[number];

interface ToolRegistration {
  name: string;
  file: string;
  /** Which shared annotation constant the registration declares, or null if none/inline. */
  annotation: SharedAnnotationToken | null;
}

/**
 * Slice every registerTool('<name>', ...) call into its own segment (from one
 * `registerTool(` to the next, or - for the last in a file - the enclosing
 * function's closing brace) and record which shared annotation
 * constant that segment declares. The name literal sits on the line AFTER
 * `registerTool(`, so we scan whole-file content (JS `\s` matches the newline)
 * rather than line-by-line. Attributing the annotation to a specific
 * registration (vs a per-file count) lets a failure name the offending tool
 * and requires the exact shared-constant tokens, which cannot plausibly appear
 * in prose.
 */
function collectToolRegistrations(): ToolRegistration[] {
  const registrations: ToolRegistration[] = [];
  const namePattern = /registerTool\(\s*(['"])([^'"]+)\1/g;
  const annotationPattern = /annotations:\s*(READ_ONLY_ANNOTATIONS|MUTATING_ANNOTATIONS)\b/;
  for (const filePath of collectToolFiles()) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const fileName = path.basename(filePath);
    const matches = [...content.matchAll(namePattern)];
    for (let index = 0; index < matches.length; index += 1) {
      const start = matches[index].index ?? 0;
      // Bound the segment at the NEXT registerTool( call. For the last
      // registration in a file, bound at the enclosing register*Tools
      // function's closing brace (the first top-level `}`) rather than EOF, so
      // trailing top-level helper functions can never be scanned as part of
      // this tool's segment and false-match an `annotations:` token in their
      // code or prose - which would mask a deleted or flipped annotation on the
      // final tool.
      let end: number;
      if (index + 1 < matches.length) {
        end = matches[index + 1].index ?? content.length;
      } else {
        const functionCloseOffset = content.slice(start).search(/\n}/);
        end = functionCloseOffset === -1 ? content.length : start + functionCloseOffset;
      }
      const segment = content.slice(start, end);
      const annotationMatch = segment.match(annotationPattern);
      registrations.push({
        name: matches[index][2],
        file: fileName,
        annotation: annotationMatch ? (annotationMatch[1] as SharedAnnotationToken) : null,
      });
    }
  }
  return registrations;
}

/**
 * Tool-name prefixes that unambiguously denote a mutation - of the board, the
 * backlog, or (for `send`) a live agent session.
 *
 * `kangentic_send_` is here because a send writes into a running PTY, which is
 * at least as consequential as a board edit: annotated read-only it would be
 * silently auto-approved in plan mode, letting a plan-mode agent launder a side
 * effect through another agent that is not in plan mode. Keep this list ahead
 * of new write verbs (an `interrupt` tool would need `kangentic_interrupt_`).
 */
const MUTATING_NAME_PREFIXES = [
  'kangentic_create_',
  'kangentic_update_',
  'kangentic_delete_',
  'kangentic_remove_',
  'kangentic_move_',
  'kangentic_register_',
  'kangentic_reorder_',
  'kangentic_promote_',
  'kangentic_link_',
  'kangentic_send_',
];

const toolRegistrations = collectToolRegistrations();
const registeredNames = new Set(toolRegistrations.map((registration) => registration.name));
const manifestNames = new Set(MCP_TOOL_MANIFEST.map((entry) => entry.name));

describe('mcp tool-list parity', () => {
  it('finds the registered tools (glob did not silently miss the files)', () => {
    expect(registeredNames.size).toBeGreaterThan(0);
  });

  it('the manifest has no duplicate tool names', () => {
    expect(manifestNames.size).toBe(MCP_TOOL_MANIFEST.length);
  });

  it('every registered tool has a manifest entry', () => {
    const missing = [...registeredNames].filter((name) => !manifestNames.has(name)).sort();
    expect(
      missing,
      `These tools are registered under src/main/agent/mcp-http/*-tools.ts but missing from `
        + `MCP_TOOL_MANIFEST (src/renderer/components/settings/mcp-tool-manifest.ts). Add an entry with a label, blurb, `
        + `and category:\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('every manifest entry names a real registered tool', () => {
    const phantom = [...manifestNames].filter((name) => !registeredNames.has(name)).sort();
    expect(
      phantom,
      `These MCP_TOOL_MANIFEST entries name no registered tool (renamed or removed?). Remove or `
        + `fix them in src/renderer/components/settings/mcp-tool-manifest.ts:\n${phantom.join('\n')}`,
    ).toEqual([]);
  });

  it('every manifest tool has its own heading in the docs/integrations/mcp-server/ concepts', () => {
    // A mention anywhere in the file used to satisfy this, which let two browser
    // tools live under a shared prose heading with no anchor of their own. That
    // is silent breakage rather than cosmetic: mcpToolDocsUrl() deep-links to
    // `#<tool name>`, and markdown derives the anchor from the heading text, so
    // a tool with no heading of its own links to nothing on the docs site.
    // A concept that groups several tools gives each an H2 or H3; one that covers a
    // single tool may carry it as its H1.
    const docContent = readMcpDocs();
    const headings = new Set(
      Array.from(docContent.matchAll(/^#{1,3} (kangentic_\w+)$/gm), (match) => match[1]),
    );
    const undocumented = MCP_TOOL_MANIFEST.map((entry) => entry.name)
      .filter((name) => !headings.has(name))
      .sort();
    expect(
      undocumented,
      `These tools have no "## <tool name>" heading in any docs/integrations/mcp-server/ concept `
        + `(the exhaustive reference). Give each its own heading in the concept for its family so `
        + `its docs anchor resolves:\n`
        + `${undocumented.join('\n')}`,
    ).toEqual([]);
  });
});

/**
 * Annotation parity guard (see .claude/rules/mcp-tool-list-parity.md).
 *
 * Every registered tool must declare `annotations:` using one of the two
 * shared constants in src/main/agent/mcp-http/annotations.ts. `readOnlyHint`
 * is load-bearing: Claude Code auto-approves read-only-annotated tools in plan
 * mode (no permission prompt), so a tool with no annotation prompts on every
 * call, and a mutation dishonestly marked read-only would be silently
 * auto-approved. These checks keep the classification present, honest, and
 * sourced from the single shared audit point.
 */
describe('mcp tool annotation parity', () => {
  it('every registered tool declares annotations via a shared constant', () => {
    const unannotated = toolRegistrations
      .filter((registration) => registration.annotation === null)
      .map((registration) => `${registration.file}: ${registration.name}`)
      .sort();
    expect(
      unannotated,
      `These tools are registered without \`annotations:\` referencing a shared constant. Add `
        + `\`annotations: READ_ONLY_ANNOTATIONS\` or \`annotations: MUTATING_ANNOTATIONS\` (imported `
        + `from src/main/agent/mcp-http/annotations.ts) to each registration. An unannotated tool `
        + `prompts for permission on every call in plan mode:\n${unannotated.join('\n')}`,
    ).toEqual([]);
  });

  it('the shared annotation constants carry the spec-correct values', () => {
    // Guards the hole the source regex cannot see: someone editing the
    // constant values in annotations.ts (e.g. flipping readOnlyHint).
    expect(READ_ONLY_ANNOTATIONS).toEqual({ readOnlyHint: true, idempotentHint: true });
    expect(MUTATING_ANNOTATIONS).toEqual({ readOnlyHint: false, idempotentHint: false });
  });

  it('no *-tools.ts file redefines the shared annotation constants locally', () => {
    // The consts were duplicated in browser-tools.ts and diagnostics-tools.ts
    // before they were hoisted; a local shadow would silently diverge from the
    // audited source, so forbid it.
    const shadowPattern = /const\s+(READ_ONLY|MUTATING)_ANNOTATIONS\s*=/;
    const offenders = collectToolFiles()
      .filter((filePath) => shadowPattern.test(fs.readFileSync(filePath, 'utf-8')))
      .map((filePath) => path.basename(filePath))
      .sort();
    expect(
      offenders,
      `These files redefine READ_ONLY_ANNOTATIONS / MUTATING_ANNOTATIONS locally. Import them from `
        + `src/main/agent/mcp-http/annotations.ts instead:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('tools named with a mutating verb are annotated MUTATING_ANNOTATIONS', () => {
    // The worst failure mode is a mutation marked read-only (auto-approved in
    // plan mode). Prefix-anchored and one-directional: a create/update/delete/
    // move/promote/link tool must be mutating; read-only tools are unconstrained.
    const dishonest = toolRegistrations
      .filter((registration) => MUTATING_NAME_PREFIXES.some((prefix) => registration.name.startsWith(prefix)))
      .filter((registration) => registration.annotation !== 'MUTATING_ANNOTATIONS')
      .map((registration) => `${registration.file}: ${registration.name} (is ${registration.annotation ?? 'unannotated'})`)
      .sort();
    expect(
      dishonest,
      `These tools have a mutating-verb name but are not annotated MUTATING_ANNOTATIONS. A mutation `
        + `marked read-only is silently auto-approved in plan mode:\n${dishonest.join('\n')}`,
    ).toEqual([]);
  });
});

/**
 * Browser-tool capability-tier annotation parity.
 *
 * The "mutating verb" check above only recognizes the
 * kangentic_create_/update_/delete_/move_/promote_/link_ board-mutation
 * prefixes, so it structurally cannot see the kangentic_browser_* family:
 * none of navigate/click/type/keypress/drag/eval start with a recognized
 * verb, yet every one of them mutates the user's loaded page (a click, a
 * keystroke, a navigation, arbitrary eval). A future edit that flipped one of
 * these to READ_ONLY_ANNOTATIONS would pass every existing assertion in this
 * file and be silently auto-approved in plan mode - exactly the worst failure
 * mode the annotation system exists to prevent.
 *
 * browser-tools.ts documents four capability tiers ("observe (screenshot,
 * query, console, wait), interact (click/type/keypress/drag), navigate,
 * eval") and every tool passes its tier as the first argument to the shared
 * `drive(<capability>, ...)` gate (see .claude/rules/browser-automation-driver.md,
 * "every CDP-driving tool routes through withGuest and declares its
 * capability tier"). That capability string is an independent,
 * architecturally load-bearing signal - withGuest uses it to gate
 * interaction, unrelated to the MCP `annotations:` field - so deriving the
 * expected annotation from it (rather than hand-listing tool names) keeps
 * this check honest and self-maintaining as tools are renamed or added.
 * Tools that attach no CDP declare no tier, so "no tier" alone cannot tell a
 * pure registry read apart from a tool that mutates the UI. Those are listed in
 * NON_DRIVING_TOOL_ANNOTATIONS below with their expected annotation stated by
 * intent, and a tool that lands there without an entry FAILS - so a future
 * non-driving tool cannot default its way into read-only.
 */
describe('mcp browser tool capability-tier annotation parity', () => {
  const BROWSER_TOOLS_PATH = path.join(MCP_HTTP_DIR, 'browser-tools.ts');

  /**
   * Browser tools that never call the CDP driver, and therefore have no
   * capability tier to derive an annotation from.
   *
   * - `list_panes` reads the pane registry and nothing else.
   * - `close_pane` clears renderer pane state through an IPC push. It attaches
   *   no CDP, but it changes what is on the user's screen, so read-only would
   *   be a lie - and would let it be silently auto-approved in plan mode.
   */
  const NON_DRIVING_TOOL_ANNOTATIONS: Record<string, SharedAnnotationToken> = {
    kangentic_browser_list_panes: 'READ_ONLY_ANNOTATIONS',
    kangentic_browser_close_pane: 'MUTATING_ANNOTATIONS',
  };

  interface BrowserToolCapability {
    name: string;
    /** The declared capability tier, or 'discovery' for a tool that declares none. */
    capability: string;
    annotation: SharedAnnotationToken | null;
  }

  function collectBrowserToolCapabilities(): BrowserToolCapability[] {
    const content = fs.readFileSync(BROWSER_TOOLS_PATH, 'utf-8');
    const namePattern = /registerTool\(\s*(['"])([^'"]+)\1/g;
    const annotationPattern = /annotations:\s*(READ_ONLY_ANNOTATIONS|MUTATING_ANNOTATIONS)\b/;
    // Two ways a tool declares its tier: the inline `drive('<tier>', ...)` gate
    // most of them use, or an explicit `capability: '<tier>'` for a tool whose
    // withGuest call lives in a helper module (open_pane, whose orchestration is
    // in browser-pane-opener.ts). Both are load-bearing values the driver gates
    // on, not annotations restated - so deriving from them stays honest.
    const capabilityPattern = /\bdrive(?:<[^>]*>)?\(\s*(['"])([^'"]+)\1|\bcapability:\s*(['"])([^'"]+)\3/;
    const matches = [...content.matchAll(namePattern)];
    const results: BrowserToolCapability[] = [];
    for (let index = 0; index < matches.length; index += 1) {
      const start = matches[index].index ?? 0;
      const end = index + 1 < matches.length ? (matches[index + 1].index ?? content.length) : content.length;
      const segment = content.slice(start, end);
      const annotationMatch = segment.match(annotationPattern);
      const capabilityMatch = segment.match(capabilityPattern);
      results.push({
        name: matches[index][2],
        capability: capabilityMatch ? (capabilityMatch[2] ?? capabilityMatch[4]) : 'discovery',
        annotation: annotationMatch ? (annotationMatch[1] as SharedAnnotationToken) : null,
      });
    }
    return results;
  }

  it('finds the browser tools (regex did not silently miss the file)', () => {
    // Guards the check below: if this regresses to 0, every filter() in the
    // next test would vacuously pass and hide a real annotation flip.
    expect(collectBrowserToolCapabilities().length).toBeGreaterThan(0);
  });

  it('every tool that declares no capability tier is classified deliberately', () => {
    // Without this, a new non-driving tool would silently inherit the read-only
    // default - the exact mis-annotation that gets auto-approved in plan mode.
    const unclassified = collectBrowserToolCapabilities()
      .filter((tool) => tool.capability === 'discovery')
      .map((tool) => tool.name)
      .filter((name) => !(name in NON_DRIVING_TOOL_ANNOTATIONS))
      .sort();
    expect(
      unclassified,
      `These kangentic_browser_* tools declare no capability tier (no drive() call and no `
        + `capability: literal). Either route them through the driver, or add them to `
        + `NON_DRIVING_TOOL_ANNOTATIONS with the annotation their real effect deserves:\n`
        + unclassified.join('\n'),
    ).toEqual([]);
  });

  it('every browser tool is annotated per its documented capability tier', () => {
    const capabilities = collectBrowserToolCapabilities();
    const mismatched = capabilities
      .filter((tool) => {
        const expectedAnnotation: SharedAnnotationToken =
          NON_DRIVING_TOOL_ANNOTATIONS[tool.name]
          ?? (tool.capability === 'observe' ? 'READ_ONLY_ANNOTATIONS' : 'MUTATING_ANNOTATIONS');
        return tool.annotation !== expectedAnnotation;
      })
      .map((tool) => `${tool.name} (capability=${tool.capability}, annotation=${tool.annotation ?? 'unannotated'})`)
      .sort();
    expect(
      mismatched,
      `These kangentic_browser_* tools are annotated inconsistently with their capability tier. `
        + `observe/discovery tools (no page side effects) must be READ_ONLY_ANNOTATIONS; `
        + `interact/navigate/eval tools (mutate the user's loaded page) must be `
        + `MUTATING_ANNOTATIONS:\n${mismatched.join('\n')}`,
    ).toEqual([]);
  });

  /**
   * Task #1290: every description says whether the tool locks the pane, and the
   * note matches the tier the driver gates the lock on (`capabilityTakesPane`).
   * An observe or non-driving tool must say it leaves the pane to the user; an
   * interact, navigate or eval tool must say it locks it. A tool that says
   * neither, or the wrong one, fails here, so an agent that asked the user to
   * sign in can trust the description when it picks its next call.
   */
  function expectedLockNote(capability: string): 'PANE_LOCK_NOTE' | 'PANE_FREE_NOTE' {
    return capability === 'observe' || capability === 'discovery' ? 'PANE_FREE_NOTE' : 'PANE_LOCK_NOTE';
  }

  it('every browser tool description says whether it locks the pane, per its tier', () => {
    const content = fs.readFileSync(BROWSER_TOOLS_PATH, 'utf-8');
    const namePattern = /registerTool\(\s*(['"])([^'"]+)\1/g;
    const matches = [...content.matchAll(namePattern)];
    const capabilities = new Map(collectBrowserToolCapabilities().map((tool) => [tool.name, tool.capability]));
    const wrong: string[] = [];
    for (let index = 0; index < matches.length; index += 1) {
      const start = matches[index].index ?? 0;
      const end = index + 1 < matches.length ? (matches[index + 1].index ?? content.length) : content.length;
      const segment = content.slice(start, end);
      // The note is appended to the description, which ends at inputSchema.
      const descriptionPart = segment.slice(0, Math.max(0, segment.indexOf('inputSchema')));
      const name = matches[index][2];
      const expected = expectedLockNote(capabilities.get(name) ?? 'discovery');
      const carriesLock = /\+\s*PANE_LOCK_NOTE\b/.test(descriptionPart);
      const carriesFree = /\+\s*PANE_FREE_NOTE\b/.test(descriptionPart);
      const correct = expected === 'PANE_LOCK_NOTE' ? carriesLock && !carriesFree : carriesFree && !carriesLock;
      if (!correct) wrong.push(`${name} (capability=${capabilities.get(name)}, expected ${expected})`);
    }
    expect(matches.length).toBeGreaterThan(0);
    expect(
      wrong.sort(),
      `These kangentic_browser_* descriptions do not end with the lock note their tier earns. `
        + `observe and non-driving tools append PANE_FREE_NOTE; interact, navigate and eval append PANE_LOCK_NOTE:\n`
        + wrong.join('\n'),
    ).toEqual([]);
  });

  it('the docs list each browser tool under the lock heading its tier earns', () => {
    // docs/integrations/mcp-server/browser-panes.md has two lists, "Lock the
    // pane" and "Leave the pane to the user", each a line of backticked tool
    // names. They are what the website docs show, so they cannot drift from
    // the tiers the driver gates on.
    const docs = fs.readFileSync(path.join(DOCS_DIR, 'browser-panes.md'), 'utf-8');
    function namesUnder(label: string): string[] {
      const line = docs.split('\n').find((candidate) => candidate.startsWith(`- **${label}.**`));
      if (!line) return [];
      return [...line.matchAll(/`(kangentic_browser_[a-z_]+)`/g)].map((match) => match[1]).sort();
    }
    const tools = collectBrowserToolCapabilities();
    const expectedLocking = tools
      .filter((tool) => expectedLockNote(tool.capability) === 'PANE_LOCK_NOTE')
      .map((tool) => tool.name)
      .sort();
    const expectedFree = tools
      .filter((tool) => expectedLockNote(tool.capability) === 'PANE_FREE_NOTE')
      .map((tool) => tool.name)
      .sort();
    expect(namesUnder('Lock the pane')).toEqual(expectedLocking);
    expect(namesUnder('Leave the pane to the user')).toEqual(expectedFree);
  });
});
