/** The two fields of a saved sign-in this reads: its server and when it was saved. */
export interface SavedSignIn {
  site: string;
  savedAt: string;
}

/**
 * The saved sign-ins a host last answered 401 for, per server: the `savedAt` of
 * the refused one. A connector that reads with a saved sign-in (GitLab's,
 * Bitbucket's) keeps one, so a revoked token shows the same Connect line on the
 * PR pill as in the Changes panel. A save writes a new `savedAt`, so reconnecting
 * clears the mark, and a later answer that is not a 401 clears it too.
 */
export class RefusedSignIns {
  private readonly refusedAt = new Map<string, string>();

  /**
   * Record what the host answered a request made with `signIn`: its HTTP status,
   * or null for an answer it accepted. A 403 or a 404 is an answer to a sign-in
   * the host accepted; a 5xx, a 408 or a 429 says nothing about it.
   */
  noteAnswer(signIn: SavedSignIn, status: number | null): void {
    if (status === 401) {
      this.refusedAt.set(signIn.site, signIn.savedAt);
    } else if (status === null || (status < 500 && status !== 408 && status !== 429)) {
      this.refusedAt.delete(signIn.site);
    }
  }

  /** True when the host last answered 401 for this saved sign-in, and it was not saved again since. */
  wasRefused(signIn: SavedSignIn): boolean {
    return this.refusedAt.get(signIn.site) === signIn.savedAt;
  }

  /** Forget every refused sign-in. For tests. */
  clear(): void {
    this.refusedAt.clear();
  }
}
