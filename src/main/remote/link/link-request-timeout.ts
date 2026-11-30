/**
 * How long an SSH link waits for its helper's answer to a request that names no
 * wait of its own. Main's pty host client waits this long plus a grace for the same
 * request, so the link's answer, a `HostRequestUnansweredError` with its method and
 * wait, arrives before main's own timer gives up with a bare `PtyHostTimeoutError`
 * (the transport's default is 15 s). Its own module with no imports, so main reads
 * it without bundling the link.
 */
export const LINK_REQUEST_TIMEOUT_MS = 30_000;
