/** What the file converters share (`file-originals.ts`, `office-originals.ts`), kept apart so neither imports the other's module. */

/** Rows of a table drawn on a page: a CSV, a TSV or a spreadsheet's sheet. The file itself keeps every row. */
export const MAX_TABLE_ROWS = 2_000;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character] ?? character);
}
