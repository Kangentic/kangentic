/**
 * How long after performShutdown begins the hard failsafe fires
 * (startHardShutdownFailsafe in shutdown.ts).
 *
 * Its own module so native-crash-event.ts can place a dump inside a quit that
 * the failsafe ended without importing shutdown.ts, which pulls the session,
 * lane and database code into the analytics module's graph.
 */
export const HARD_SHUTDOWN_DEADLINE_MS = 6000;
