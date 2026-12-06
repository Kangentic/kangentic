/**
 * PR resolver errors. Kept in a leaf module (no imports of the registry or any
 * connector) so both the registry and individual provider adapters can import the
 * error class as a value without forming a circular dependency.
 */

/**
 * Thrown by a connector's resolve methods when the platform resolver cannot run
 * at all - the CLI is missing/unauthenticated, or no connector matches the
 * remote. Platform-agnostic so `pr-linking.ts` can catch it without importing
 * any provider-specific error (e.g. GitHub's GhUnavailableError, which connectors
 * translate into this).
 */
export class PRResolverUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PRResolverUnavailableError';
  }
}

/**
 * The resolver cannot run because Kangentic holds no sign-in for the server the
 * repository lives on, or the server refused the one it holds. A connector that
 * signs in with a connection made in Backlog > Import throws this, so the
 * Changes panel can name the server to connect instead of showing no checks.
 * `host` is the server's host name as people read it (`gitlab.com`).
 */
export class PRSignInRequiredError extends PRResolverUnavailableError {
  constructor(readonly host: string) {
    super(`Connect ${host} in Backlog > Import Tasks.`);
    this.name = 'PRSignInRequiredError';
  }
}

/**
 * Thrown when the platform answered and refused to create a pull request (no
 * commits between the branches, a branch policy, a malformed base). `output` is
 * what its CLI printed, for the agent that fixes it.
 */
export class PRCreateError extends Error {
  constructor(readonly output: string) {
    super('The platform refused to create the pull request');
    this.name = 'PRCreateError';
  }
}

/**
 * Thrown when resolution failed transiently (network / platform 5xx / rate-limit
 * / timeout) rather than because there is no PR. Callers preserve the existing
 * link and report a distinct status instead of "not found".
 */
export class PRResolverTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PRResolverTransientError';
  }
}
