// @ts-check
import { defineConfig } from 'eslint/config';
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import { builtinModules } from 'node:module';

export default defineConfig(
  // packages/launcher is deliberately zero-dep plain CommonJS with no build
  // step; packages/protocol IS linted under the same strict rules as src/
  // and tests/ below (see the `packages/protocol/src/**` entry in the next
  // block's `files`), so it is NOT in this ignore list.
  { ignores: ['node_modules/', '.vite/', '.kangentic/', 'dist/', 'build/', 'packages/launcher/'] },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}', 'packages/protocol/src/**/*.ts'],
    // The preset React's own docs name (react.dev, "ESLint plugin"): rules-of-hooks
    // and exhaustive-deps plus the React Compiler rules. There is no separate JSX
    // plugin: React recommends none, and eslint-plugin-react (our old source of
    // react/jsx-key) has no ESLint 10 release; its peer range stops at ESLint 9.
    // So a missing `key` on a list element has NO CI check any more. It is caught
    // by React's dev-runtime console warning and by /code-review, which lists it
    // as a review-only convention. Restore a lint rule here once a plugin that
    // supports ESLint 10 ships one.
    //
    // The compiler rules move every render-time `ref.current = value` mirror into
    // a dependency-less `useLayoutEffect`. That mirror is hand-written at each
    // site on purpose: a shared `useLatestRef` hook fails `exhaustive-deps`,
    // which treats a ref as stable only when it comes from a same-file `useRef()`
    // call and suppresses its "ref value will have changed by cleanup" warning
    // only when a same-file `.current =` assignment exists, so a hook-returned
    // ref trips both at every consumer.
    extends: [reactHooks.configs.flat['recommended-latest']],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      // TypeScript strict
      '@typescript-eslint/no-explicit-any': 'error',
      // Terminal/PTY/ANSI parsers legitimately match control chars (\x1b, \x07, ...) in
      // regexes. no-control-regex targets accidental control chars; here they are
      // intentional, so it is off for the TypeScript source and tests.
      'no-control-regex': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
      }],
      // We do not run React Compiler. This rule only reports that the compiler
      // would skip memoizing a component that calls TanStack Virtual's
      // useVirtualizer (five sites), which has no code-side fix.
      'react-hooks/incompatible-library': 'off',
    },
  },
  {
    // src/shared is code more than one process runs, so it imports only itself and packages
    // that load anywhere. A main, preload or renderer import, Electron, or a Node built-in
    // would break whichever process cannot load it (.claude/rules/shared-domain-folders.md).
    // The regex form, because gitignore-style `group` patterns are hard to predict against
    // specifiers that start with `../`.
    files: ['src/shared/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          {
            regex: '^(\\.\\./)+(main|renderer|preload|devtools)(/|$)',
            message: 'src/shared runs in several processes and never imports src/main, src/renderer, src/preload or src/devtools. Move the shared part into src/shared.',
          },
          {
            regex: '^electron(/|$)',
            message: 'src/shared never imports Electron: the renderer and the web demo cannot load it.',
          },
          {
            regex: `^(node:|(${builtinModules.filter((name) => !name.startsWith('_')).join('|')})(/|$))`,
            message: 'src/shared never imports a Node built-in: the renderer and the web demo cannot load it. Put Node-side code under src/main.',
          },
        ],
      }],
    },
  },
  {
    files: ['src/main/agent/*.js'],
    languageOptions: {
      globals: { ...globals.node },
      sourceType: 'commonjs',
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      'no-undef': 'off',
    },
  },
  {
    // ESM plugin files injected into agent CLIs; they run in Node.
    files: ['src/main/agent/**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
);
