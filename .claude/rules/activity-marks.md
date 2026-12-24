---
paths:
  - "src/renderer/components/ActivityMark.tsx"
  - "src/renderer/components/IconSlot.tsx"
  - "src/renderer/components/board/TaskCard.tsx"
  - "src/renderer/components/command-bar/**"
  - "src/renderer/components/monitor/**"
  - "src/renderer/components/sidebar/**"
  - "src/renderer/components/terminal/**"
  - "src/renderer/components/board/CommandTerminalButton.tsx"
  - "src/renderer/components/layout/AppRail.tsx"
---
# Rule: activity marks come from branding, move on composited properties, and never eat a click

The fifteen glyphs that express agent, terminal and workflow activity are owned upstream in
`@kangentic/branding` (`assets/activity/`), so desktop, web, and mobile cannot drift.
`components/ActivityMark.tsx` is the only consumer. Three classes of bug have shipped from this
one component: a non-composited animation that stops producing frames whenever the renderer's
main thread is blocked, an `innerHTML` re-assign that destroys the node under the cursor and
makes Chromium drop the click outright, and a frozen-motion override that lost the cascade and
silently did nothing. Each is invisible in review and obvious in production. Background,
measurements, and the upstream geometry history live in
[docs/architecture/renderer/activity-marks.md](../../docs/architecture/renderer/activity-marks.md).

## The rule

- **Never hand-author a mark.** Marks come from `@kangentic/branding`. `ActivityMark` imports
  each with `?raw`, strips the packaged `<svg>` wrapper, and injects the inner markup into a
  `<g>` under a React-authored root. That root shape is load-bearing and must not become
  `BrandMark`'s wrapper-`<span>` form: the root `<svg>` is the element a caller's Tooltip
  wraps (`TaskCard` shows the activity reason that way), so it must take the tip's pointer and
  focus handlers itself, which `ActivityMark` passes through with its other props.
- **Motion is always on a composited property.** Chromium composites only `transform` and
  `opacity`. Anything else stops producing frames for exactly as long as the main thread is
  blocked. Which primitive a mark gets is decided by its geometry, not by taste: a circle's
  symmetry group is continuous, so the three round working marks rotate (`.kng-spin`); a rounded
  square's is discrete, so `terminal-working` cannot travel a dash at all and blinks its whole
  prompt instead (`.kng-blink`, an `opacity`). `.kng-march` still ships but no mark uses it.
- **Three things bite silently.** `ActivityMark`'s timeline anchor must select EVERY motion
  class, because none of the primitives is phase-invariant. Any consumer that freezes motion
  must do the same AND must use `!important`: `ActivityMark` imports the packaged CSS from
  node_modules, so `.kng-spin` arrives unlayered and outranks every Tailwind utility, which
  compile into `@layer utilities`. And the packaged CSS must ship no animation fill mode, or a
  stopped blink rests at its 0.06 trough instead of visible. The shared 1400ms period across all
  primitives is what keeps a rotating agent ring in lockstep with a blinking chip in the same
  sidebar row.
- **Marks are `currentColor` only.** The CALL SITE supplies `text-active` / `text-attention` /
  `text-fg-muted`. Never hardcode a hex: `--kng-active` and `--kng-attention` are desktop-only
  values that mobile and web deliberately diverge from.
- **The injected `<g>` is `pointer-events: none`, and stays there.** Re-assigning its `innerHTML`
  on a `mark` change destroys the node the cursor is over, and Chromium then drops the click.
  Hits must land on the React-authored `<svg>`, which survives a `mark` change. So the `none`
  never moves up to the root, which `TaskCard`'s Tooltip needs hit-testable, and the
  `<g>` never gets `key={mark}`.
- **An icon that changes ELEMENT TYPE between states goes through `IconSlot`.** A branch that is
  lucide at rest and `ActivityMark` when active unmounts the `<svg>` too, which no change inside
  `ActivityMark` can reach. `components/IconSlot.tsx` is a fixed-size `<span>` all branches
  share, so React reconciles the one span in place across the swap and the span absorbs the
  pointer. Wrap ONCE around the icon the branching produced, never per branch, so a future
  branch cannot silently opt out. A slot neutralizes the element it wraps, so a mark inside one
  labels itself with `aria-label`, and its Tooltip wraps the slot (or the slot's button), never
  the mark. `IconSlot` forwards the props a Tooltip clones onto its child; `MonitorCard`'s
  `StateGlyph` is the worked example.
- **The OS reduced-motion preference never stops a mark in the desktop app.** Main appends
  Chromium's `force-prefers-no-reduced-motion` switch at module scope in `src/main/index.ts`,
  because a stale cached `reduce` once froze every mark until a relaunch. The only off switch is
  Settings > Performance > Animations (`.no-motion`). Never gate desktop motion on the media query
  again, and never move the switch behind a condition. The reduced-motion CSS stays for the web
  build, where a visitor's own preference holds. `.no-motion` zeroes animations only, so a
  transition that reduced motion stops needs its own `.no-motion` line.
- **An agent's mark comes from `agentActivityMark`** (`components/board/agent-wait.ts`). A
  session that needs the user wears one of four amber marks: the envelope (`agent-idle`) for a
  finished turn, the pennant (`agent-stopped`) for a finished turn the board has stopped on (or a
  stalled workflow task with no running agent, `isStallFlagged`), the
  speech bubble (`agent-question`) for a question or a wait whose kind the agent did not report,
  and the quartered shield (`agent-approval`) for a tool or plan to approve. Every surface that
  draws an agent's mark asks that one function (TaskCard, the Workflows inspector and agent pane,
  `monitorActivityMark`). The bottom panel's session tab asks it through `titleRowMark`, over the
  card's own `useTaskProgress` state, so a tab draws exactly what its task's card draws in its title
  row. The sidebar count and the Monitor's Idle tile keep the envelope for all
  four waits. The shield's ink is 18 by 20; it renders at the same size.
- **There is no `-rest` mark.** Rest is the `-idle` geometry in a muted tone. `data-rest` on the
  root is the reduced-motion strategy (`static` / `keep-dash` / `drop-dash`), NOT a tone, and only
  the web build applies it. Test selectors key off `data-mark`.
- **Sizes are fixed by role.** Two keylines: 18 for indicators, 20 for controls. Size floors are
  12 for indicators and 16 for controls. The one empty-state mark, the New conversation target's
  (`StartConversationTarget`), is neither and renders at 40. Control marks render at size 20 (the app rail's Terminal and Workflows items among them), except two
  that render at the 16 floor because each sits on one line beside its own text: the board
  toolbar's Command Terminal button, beside its name, and an open workflow's Workflows crumb
  (`WorkflowBreadcrumb`), beside the crumb's 15px word. Indicators render at 16
  (`TaskCard`, a card's Paused footer, and the sidebar's three indicator components), 14 in
  `TerminalPanel`'s session tabs, where the mark sits beside 12px text (its ring is 10.5px against
  the label's 9px capitals), 14 too in the Designer's bar (`ArtifactAgentDrawer`), beside its 12px
  name, and 12 in an activity reason's tip. Move
  the sidebar's three indicator components together or the row goes ragged.
- **lucide stays everywhere else** (140+ files). Column icon names are persisted as kebab-case
  strings in the DB, so `utils/icon-registry.ts` resolves them, loading lucide's whole glyph map
  lazily (`ui-conventions.md`, Icons).

## Enforcement (self-maintaining)

- **Test (geometry):** `tests/unit/activity-mark.test.ts` pins the r=10 control ring, the r=9
  agent ring, and the envelope's 18 x 16 box, as the guard against a silent upstream reshape.
  Runs in CI via `npm run test:unit`.
- **Test (render):** `tests/unit/activity-mark-render.test.ts` covers the injected markup and the
  motion classes. `tests/ui/activity-marks.spec.ts` covers the rendered marks.
- **Test (clicks):** `tests/ui/command-terminal.spec.ts` covers both hazard variants, a mark flip
  and an element-type swap, with red-green mouse-level tests, but only for `StopButtonIcon`. The
  other adoptions ride on the shared component.
- **Test (OS preference):** `tests/e2e/os-reduced-motion.spec.ts` launches the real app on CI's
  Linux with a GTK `settings.ini` that turns animations off. It first checks that the OS really
  asks for less motion, then asserts Chromium's own value and the renderer's both report no
  preference, so deleting the switch fails it. The renderer read lifts Playwright's default
  `no-preference` media emulation first, or it would pass with or without the switch. This test,
  not this rule, guards the switch. The rule's `paths:` do not cover `src/main/index.ts`, so an
  edit there never loads it. The gap is that Windows and macOS read a system-wide setting a test
  cannot scope to one process, so the spec skips there.
  `tests/unit/no-motion-parity.test.ts` holds every reduced-motion rule in `index.css` and every
  Tailwind `motion-reduce:` utility to a `.no-motion` counterpart. Both run in CI.
- **Review:** `IconSlot` adoption is the read-trigger gap this rule cannot close. The hazard
  appears when someone CREATES a new branching icon, which a path-scoped rule does not fire on,
  so `/code-review` is the backstop for new sites.

## Scope

Renderer code that renders an activity mark. `IconSlot` has been adopted at `StopButtonIcon`,
`PauseButtonIcon`, the mark in the Designer's bar (`ArtifactAgentDrawer`), `MonitorCard`'s `StateGlyph` and `ActivityCellContent`, the Activity cell the
Agent Monitor's table and a Workflows row share (a finished session's lucide check swaps with the
mark inside a clickable row). That is what has been ADOPTED; a new branching icon is the hazard.
The app rail's Workflows item is a mark flip only (`workflow-idle` and `workflow-working`, toned by
the call site), so it needs no slot. The Workflows crumb is not even a flip: it always draws
`workflow-idle`, untoned, because it names the list and not a live state. `TaskCard` is a mark flip only, with its reason in a Tooltip around the mark, so it is
deliberately not a slot candidate. `TerminalPanel`'s session tab is the same: one `ActivityMark`
in every state, with its reason in the tab's Tooltip. Does not govern lucide icons, which stay
everywhere else.
