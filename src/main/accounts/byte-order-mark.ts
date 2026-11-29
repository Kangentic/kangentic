/** U+FEFF, which some Windows editors write at the start of a UTF-8 file. */
const BYTE_ORDER_MARK = 0xfeff;

/**
 * The text without a leading byte order mark, which is no content: `JSON.parse` refuses it.
 *
 * A module of its own, with no imports, because agent adapters use it and adapters load in the pty
 * host, the retrieval worker and the remote helper. `home-record.ts` imports `safe-write`, which
 * reaches Sentry, so taking this from there put Sentry in each of those bundles.
 */
export function withoutByteOrderMark(text: string): string {
  return text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
}
