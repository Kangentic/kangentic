/**
 * How long a choreography `send`'s waitFor may take: the agent's recorded turn, played on the
 * recording's own clock, which no pacing shortens. Its own module, free of the player's asset
 * imports, so the registry test and the demo tier read the same number the player waits by:
 * scene-registry.test.ts holds every sent turn under it, and static-demo.spec.ts gives a scene with
 * a `send` that much more time for its first cycle.
 */
export const SEND_TURN_TIMEOUT_MS = 90_000;
