---
paths:
  - "src/shared/**"
---
# Rule: src/shared is code two processes run, filed by domain

`src/shared/` once held 130 files flat at its root, so a reader could not tell which subsystem
owned a file, and 24 of them were imported by main alone or by the renderer alone. Each file now
sits in a folder named after the `src/main/` or `src/renderer/components/` domain it belongs to,
and a file only one process uses lives in that process. The folders under `src/shared/` are the list, and AGENTS.md's project structure names
the layout.

## The rule

- **A file belongs in `src/shared/` only when more than one process runs it.** Two or more of
  main, preload and the renderer import it, or another shared file does (`types.ts` included). A
  file only main imports goes to the main subsystem its doc comment names, or `src/main/shared/`
  for a generic helper. A file only the renderer imports goes next to its importer, or
  `src/renderer/utils/` when two renderer areas import it.
- **A new shared file goes in a domain folder, never the root.** Name the folder after the
  `src/main/` or `src/renderer/components/` folder with the same meaning (`git/`, `workflows/`,
  `browser/`...). Never reuse a main folder's name for another meaning: there is no shared
  `boards/` (tracker integrations in main) and no shared `platform/` (OS power holds in main).
  Shared `board/` is the Kanban board, named after `src/renderer/components/board/`. `utils/` is
  the one folder with no domain, for a helper such as `shell-quote.ts` that serves several, as
  `src/renderer/utils/` does in the renderer. The root holds only `types.ts`, `ipc-channels.ts`
  and `docs-links.ts`.
- **No barrel files.** A domain folder has no `index.ts`. Import each module by its own path, as
  Vite's performance guide asks.
- **Shared code imports only shared code and packages that load anywhere.** Never `src/main`,
  `src/renderer`, `src/preload`, `src/devtools`, `electron` or a Node built-in. The renderer and
  the web demo cannot load the last two.

## Enforcement (self-maintaining)

- **Lint (mechanical, CI):** `no-restricted-imports` in `eslint.config.mjs`, scoped to
  `src/shared/**`, fails on an import of `src/main`, `src/renderer`, `src/preload`, `src/devtools`,
  `electron` or any Node built-in (read from `node:module`'s `builtinModules`, so a new built-in is
  covered). An npm package that shares a built-in's bare name (`punycode`, `buffer`) is blocked
  too; shared code has never needed one. Runs via `npm run lint`. `tests/unit/shared-domain-imports-lint.test.ts` lints sample
  imports through the real config, so the block cannot be dropped or stop matching unnoticed.
- **Test (mechanical, CI):** `tests/unit/shared-domain-folders.test.ts` fails on a file at the
  `src/shared/` root outside the three named above, and on an `index.ts` in any shared folder.
  Runs via `npm run test:unit`.
- **Review:** whether a file has importers in two processes, and which domain folder fits it, is
  judgment. `/code-review` checks it.

## Scope

Everything under `src/shared/`, and a file moving into or out of it. A branch that predates the
move runs `node scripts/move-shared-domains.mjs` once after it rebases, to rewrite the old-path
imports and text it added.
