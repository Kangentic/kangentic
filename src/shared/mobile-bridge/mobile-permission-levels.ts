/**
 * The phone permission groups and level rules. They live in
 * `@kangentic/protocol` so the phone names a grant the same way this app does
 * (the phone's Devices screen shows the level). Imported from the leaf module,
 * not the package root, so the renderer does not pull in the crypto the root
 * re-exports, the same way `shared/mobile-bridge/relay.ts` imports its protocol leaf.
 *
 * Every verb is in exactly one of the two groups
 * (`tests/unit/mobile-permission-levels.test.ts`), so a verb added to the
 * protocol fails CI until someone decides which group it joins.
 */
export {
  MOBILE_VIEW_VERBS,
  MOBILE_CONTROL_VERBS,
  capabilitiesForLevel,
  sameVerbSet,
  levelForCapabilities,
} from '@kangentic/protocol/capabilities/levels';
