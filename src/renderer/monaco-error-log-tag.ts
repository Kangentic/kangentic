/**
 * Prefix of the console line monaco-error-funnel.ts logs for a handled report.
 * It has a file of its own because tests/ui/helpers.ts collects those lines, and
 * Playwright loads what it imports as CommonJS, where the `import.meta` in the
 * funnel is a syntax error.
 */
export const MONACO_HANDLED_ERROR_LOG_TAG = '[MONACO]';
