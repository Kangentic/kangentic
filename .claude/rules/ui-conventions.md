---
paths:
  - "src/renderer/**"
---
# Rule: renderer UI conventions

The renderer has shared primitives, selectors, and styling floors that keep the UI consistent,
readable, and testable. New UI code reintroduces raw elements, tiny fonts, and inconsistent
chrome unless these are stated.

## The rule

- **Icons:** use Lucide React icons, never `CircleDashed` (the owner rejected it for every state
  it was tried on). No inline SVGs. Exactly five files are exempt. Three
  consume a shipped `@kangentic/branding` asset that cannot be a lucide glyph:
  `components/BrandMark.tsx` (the brandmark lockup), `components/ActivityMark.tsx` (the fifteen
  activity marks, shared with the website and mobile app), and
  `components/command-bar/CommandTerminalIcon.tsx` (a wrapper over `ActivityMark`). The fourth,
  `components/workflows/NoWorkflowsIllustration.tsx`, is the Workflows empty state's drawing of
  four linked cards: its curves are a diagram, not an icon, so no lucide glyph can draw them. It
  paints only theme tokens and never moves. The fifth, `components/VendorMark.tsx`, draws a
  vendor's own mark: an agent's on its Accounts card (`AgentLogo`), a tool's beside an artifact
  that lives there (`ArtifactPlatformLogo`), and a board provider's in Import Tasks and its
  Connect dialog (Jira, Linear, GitLab, Bitbucket, Obsidian and Trello, through `ArtifactPlatformLogo`). No lucide glyph
  is a logo, and a list of logins, links or providers is where vendors have to be told apart. The
  marks are all `currentColor`, held as element data in `agent-marks.ts` (the set kangentic.com
  draws) and `artifact-platform-marks.ts`. It
  never moves, and a vendor with no mark gets a generic lucide icon, never a guessed one. Each
  exempt file carries a comment naming this rule.
  Adding a sixth needs the same justification, not a silent inline `<svg>`.
- **An icon stored by name resolves through the icon registry.** Column and shortcut icons are
  persisted kebab-case names, rendered with `RegistryIcon`, `ColumnGlyph` or `SwimlaneIcon`
  (`utils/swimlane-icons.tsx`). Never import lucide's `icons` map: only `utils/icon-catalog.ts`
  does, behind a dynamic import, since eager it cost every web demo frame 2.3 MB of heap. An icon
  a stock board names belongs in `CORE_ICONS` (`utils/icon-registry.ts`). The scan in
  `tests/unit/swimlane-icons.test.ts` and `assertVendorChunksLazy` in `scripts/build.js` enforce it.
- **One icon, one story.** A lucide glyph means one thing across the app. Reuse an icon only where
  it tells the same story (Settings2 is the Column Manager on the toolbar, in a column's menu and
  in the dialog's header). A look-alike counts as the same icon: CircleGauge is Gauge in a circle.
  Grep the renderer for a glyph before you pick it. An icon a user picks and stores by name (a
  column or shortcut icon) is exempt, since the user chose it. The #1368 sweep found ten glyphs
  with two stories each, among them LayoutGrid on a settings tab, a dialog row and a canvas tool,
  and fixed every one.
- **List keys:** every JSX element rendered from `.map()` (or any array) carries a stable `key`.
  This is review-only. `react/jsx-key` used to enforce it, but that rule ships with
  `eslint-plugin-react`, which has no ESLint 10 release (its peer range stops at ESLint 9), so
  since the ESLint 10 move no lint rule or CI test catches a missing key. React's dev runtime
  logs a console warning, which CI never sees. Restore a lint rule in `eslint.config.mjs` once a
  plugin that supports ESLint 10 ships one.
- **Dropdowns:** use the shared `Select` component from
  `src/renderer/components/settings/shared.tsx`, never a raw `<select>` with inline classes.
  The shared component renders `appearance-none` with a custom ChevronDown for correct spacing.
  A short fixed choice (two to four options whose labels fit) is not a dropdown: use
  `SegmentedControl` (`CardChoiceRow` in a settings card), so every option shows and any is one
  click away. Mechanical in the settings tabs only (`settings-card-design.test.ts`); review
  elsewhere.
- **Settings text fields commit on blur, Enter, or unmount, not per keystroke.** Use `SettingTextInput`
  (`settings/shared.tsx`), the text sibling of `Select`. A settings write is not cheap: one
  `config:set` is a synchronous whole-file write in main plus a `config:get` + `config:getGlobal`
  round trip plus a runtime re-apply, so a per-keystroke field paid all of that once per
  character. It commits on blur, Enter, or unmount. The unmount flush is not optional: removing a
  focused input fires no blur, and the panel unmounts that way on both of its keyboard close
  paths (Escape, and the `settings.toggle` shortcut, which skips the exit animation), so without
  it a typed-but-unblurred edit is silently dropped where the per-keystroke field had saved it.
  Four kinds of field are exempt, and each says so at its own call site:
  - A field with an adjacent action button that reads the PERSISTED value (the CLI path's
    re-detect, the remote-execution url and basic-auth fields' Test connection). Deferring the
    write disables the button while typing and races the action against the write the blur
    started. Adopting these needs an awaitable commit, not just a boundary.
  - A field kept per-keystroke to match the commit boundary of the sibling group it sits in
    (`agent-execution-fields.tsx`'s Server Working Directory), so one section does not mix two
    boundaries.
  - The two tabs that hand-rolled the boundary before it was shared and layer more on top of it:
    `MobileDevicesTab`'s relay address (URL validation plus a probe against the DRAFT, not the
    persisted value) and `ShortcutsTab`'s command fields (which commit a whole array item).
  - Number inputs, which are not converted and still write per keystroke.
- **Setting label + description:** use the shared `SettingText`
  (`src/renderer/components/SettingText.tsx`), or its `SETTING_LABEL_CLASS` /
  `SETTING_DESCRIPTION_CLASS` when a surface needs the two parts separately. Never re-type the
  label/description class pair inline.
- **Settings tabs are cards.** Build a settings tab from `SettingsCard` and its tiles
  (`settings/settings-card.tsx`), never a hand-rolled row. The layout, depth, alignment and
  one-line description budgets are in `settings-card-design.md`.
- **Control fill:** every input-like control draws one fill, border, and value colour, off the
  `surface-control` / `edge-input` tokens. Use `FIELD_CONTROL_CLASS` / `FIELD_SELECT_CLASS`
  (`src/renderer/components/Field.tsx`) in dialogs and `INPUT_CLASS`
  (`settings/shared.tsx`) in the settings panel. `Combobox`, `ToggleCard`, and
  `SegmentedControl` each match that fill deliberately and say so in a comment, so a one-off
  `bg-*` on a new control breaks a family that is being held together by hand.
- **Numeric counts:** use the shared `CountBadge` (`src/renderer/components/CountBadge.tsx`).
  Do not inline badge styles. The standard count is `variant="tinted" size="pill"`, placed right
  after the label it counts, and it centers the digits on their own ink. The pill sets no text
  color: its fill and edge mix from `currentColor`, so it takes its parent's tone. Inside a
  control that sets a tone (a tab, a toggle, the Filter button) let it inherit, so it follows
  hover and selection. After a plain label, pass the label's tone on the badge (`text-fg-muted`,
  `text-fg-faint`): `<body>` is `text-fg`, so an untoned pill renders bright. A count
  overlaid on an icon is a solid `xs` circle, and one exists: unread announcements on the app
  rail's News item (the accent). The Changes panel's Pull request section draws the other solid
  count, in `tone="danger"`, after its label. A count overlaid on a labeled control is the
  `outline` `sm` circle, and one exists: the running terminals on the board toolbar's Command
  Terminal button, a ring and a digit in the state's tone, so it does not read as the solid badge that means
  unread. It is 16px with an 11px bold digit, because an outline has no fill to carry it: at the
  solid badge's 14px it was hard to make out. A state overlaid on a header icon is `IconBadge`
  (`src/renderer/components/IconBadge.tsx`): the same 14px circle with an icon and no number, one
  per button. The Changes button's is its git state (`gitWorkBadge` picks the one). The Browser and
  Artifacts buttons share one rule (#1518): a pulsing green Play while something works, and a still
  clock when nothing does, green for a page no agent drives and amber for a Designer that waits on
  the user. A stopped page is a still red X. Only Play moves, and the kind decides that, never a
  prop. Every overlay is `aria-hidden`, with what it says in the control's tooltip. The Artifacts
  button is the one exception, by the owner's decision (#1509): its tip keeps to the action and the
  hotkey, and the button's `aria-label` says the state. A count
  in parentheses ("Completed (7)") or a bare number aside stays text.
- **Confirmations:** use `ConfirmDialog` for all yes/no prompts; set `showDontAskAgain` when the
  confirmation should be suppressible. Never build a one-off modal for a simple confirmation.
- **Dialog dismissal:** all dialogs use a global `useEffect` Escape key listener.
- **Test selectors:** add `data-testid` and `data-swimlane-name` attributes for test selectors.
- **Clickable controls ignore text selection.** A hand-rolled clickable control (a non-`button`
  element with an `onClick` and an action cursor: `cursor-pointer`, `cursor-grab`, `cursor-move`,
  `cursor-col-resize`, `cursor-row-resize`) carries `select-none`, so a press that drifts a few
  pixels runs the gesture instead of selecting the label. The cursor set is the one
  `light-dismiss-denylist.md` already enumerates. A drag source counts: the board's `TaskCard` is
  `cursor-grab`, and a stray selection breaks a drag at least as badly as it breaks a click.
  Native `<button>` gets this from
  the `@layer base` rule in `index.css`, which stays scoped to native buttons because `role="button"`
  is spread onto dnd-kit wrapper divs. `user-select` is inherited, so a container's `select-none`
  reaches every descendant: where a control holds text a user copies (a live output line, a ticket
  id), put `select-text` on that child rather than dropping the container's `select-none`. A control
  that should not carry it (a bare checkbox wrapper, an empty spacer, or a row that scopes
  `select-none` to its text-bearing child instead) opts out with `// select-none-ok: <reason>`.
- **Minimum font size:** default small text is `text-xs` (12px). The minimum is `text-[11px]`,
  reserved for very tight spaces (badges, column headers). Never `text-[10px]` or smaller
  without explicit approval. Empty states, descriptions, and hints use `text-sm` (14px) or larger.
- **Avoid hover-only controls for important actions.** Hover-revealed buttons
  (`opacity-0 group-hover:opacity-100`) get overlooked and exclude keyboard / touch users.
  Prefer a right-click context menu or an always-visible control; reserve inline visible buttons
  for the single most-used primary action. Default to visual subtraction over addition.
- **A hovered item never looks selected.** Where one of several items can be selected, lit or
  open (a rail item, a tab, a row, a toggle), hover on the others is a weaker step than that
  state, never the same fill and text colour. On the app rail, pointing at Usage while on Projects
  drew Usage exactly as the lit item, so two items looked selected. The pattern: the selected
  state rests on the full fill (`bg-surface-hover text-fg`) and hover takes about half of it with a
  dimmer name (`hover:bg-surface-hover/50 hover:text-fg-tertiary`). A selected item needs no hover
  change of its own. A keyboard highlight that is meant to match hover (the current option of a
  listbox) is the one exception, marked `// hover-selected-ok: <reason>`.
- **No colored edge stripes.** No colored bar down one side of a row, card, note, callout or
  picked line: a left or right border 2px or wider with a color, or a one-side inset box-shadow
  bar. It reads as a machine-made design tell. Mark state with a full-row tint, brighter or bolder
  text, a full outline, or a small badge instead. Rendered Markdown blockquotes and GitHub alerts
  keep their bar, because that is Markdown's own convention, and they are styled in `index.css`.
  A site that needs a stripe anyway is marked `// edge-stripe-ok: <reason>`.
- **A persistent chrome row stays usable at the 964x600 floor.** The title bar, the app rail, the
  board and backlog toolbar, and the status bar are always on screen, so every one of them has to
  hold at `minWidth: 964` / `minHeight: 600` (`src/main/index.ts`) with the project panel at BOTH
  extremes: closed, and its 400px maximum, which nothing clamps to the window. The 64px app rail
  (`components/layout/app-chrome.ts`) is always there, so a 400px panel at a 964px window leaves
  the toolbar 500px, and that is the number to design against, not the window width (the collapse
  ladder was sized at 495, so it has 5px to spare). The floor is
  the 900 the rows were sized against plus the rail: widen the rail and the floor moves with it
  (`tests/unit/chrome-layer-inset.test.ts` holds the sum). The rail is a column, so its floor is
  the 600px height: every item, the Update item included, has to fit it.
  - **Give the row a shrink strategy, never a single victim.** A row of content-sized children
    with one flexible child makes that child pay for everything: the board toolbar's fixed 21rem
    search meant the "Add column" label wrapped and then clipped off the right edge, with
    `body`'s `overflow-hidden` and no scrollbar to recover it. Decide the order controls give
    ground in, and write it down. A control may leave the row as the last step only when another
    control that is always on screen does the same thing: the toolbar drops its Command Terminal
    button at the narrow end because the app rail's Terminal item stays.
  - **Collapse on the row's own width, not the viewport's.** Read the space the row actually
    has, with the sidebar already subtracted, so one rule covers every sidebar width and the row
    responds to a sidebar drag as well as a window resize. A threshold that does not depend on
    text is a container query: `@container` on the row plus `@[NNNpx]:` variants
    (`BoardManagerDialog`, `MonitorBody`, `form-layout.tsx`). A row whose collapse depends on how
    wide its labels are picks its step by measuring them instead, because a width measured on
    English does not hold in another language: German and Russian left the toolbar search 44px
    across between two fixed steps. `src/renderer/components/board/toolbar-collapse.ts` is the
    worked example (a pure step choice plus `data-*` variants the step sets), as `Tabs.tsx` is for
    a tab row. Every class must be a complete literal, since Tailwind scans source text.
  - **An icon-only control keeps its name.** `hidden` on a label removes it from the
    accessibility tree, so a control that sheds its text carries an `aria-label`, and its hover
    text is a Tooltip ([[one-tooltip]]).
  - **Watch the flexible child, not just the clipping.** A search field with a max and no min
    absorbs the whole shortfall silently: the row fits perfectly while the field shrinks to
    92px. "Nothing clipped" is not the same as "still usable", and only the first is visible in
    a layout check.
- **Copy for labels and descriptions.** House writing style is the always-on
  [[writing-style]]; this bullet adds what is specific to UI copy, most of it to a settings row.
  - **One sentence, about 110 characters.** That is what fits the row's `text-xs` column without
    wrapping past two lines. "Two sentences" is not a budget; it wrapped to four lines in practice.
    State the effect and, if it is genuinely needed, one distinguishing clause. Drop flag names,
    issue numbers, and "applies only to X sessions" caveats. Model: existing registry entries like
    "Fold away large unchanged spans so a big file shows only the changed hunks with a little
    context." That budget is for a description behind an info icon. One a settings card shows
    inline has to fit on one line, 54 to 66 characters (`settings-card-design.md`).
  - **Never open with a rhetorical or leading question** ("No app yet?", "Need help?"). A question
    presumes a state the reader may not be in, and the section is not conditioned on the answer.
    Write the noun phrase for what is behind the control, and keep sibling labels parallel ("How
    the relay works" / "How to install and pair").
  - **Essential AND non-obvious.** On a panel a user opens constantly (New Task, task detail,
    settings), that is the bar for any standing text. A label that teaches a feature is paid on
    every open and learned once. When asked to cut text load, give a verdict per string (essential?
    non-obvious? keep or cut), not layout variants that relocate the same sentences. A hint that
    compensates for an unclear control means the control needs fixing, not the hint.
  - **Static messages are as short as clarity allows.** Intros, step text, hints, footnotes,
    banners and error lines carry the fewest words that stay clear. Cut text before explaining
    more, and cut a sentence that a heading or the control already says (a dialog intro that
    repeats its own steps).
  - **No wrapping where avoidable.** A label, button, hint, step, banner or static message fits on
    one line at its container's real width. When it does not, cut words before widening the
    container or accepting a second line. Text the user or a provider wrote (a task title, a
    description, an error message from a server) is exempt.
  - No raw hex, byte codes, control-code literals, or escape sequences in a label or description
    (not "Send Ctrl+H (0x08) instead of Delete (0x7F)"). Describe the behavior a user sees
    ("Backspace deletes the whole previous word instead of one character").
  - Do not justify a platform-agnostic (or otherwise universal) default with platform-specific or
    otherwise scoped language ("...the way Windows terminals behave"). That justification stops
    holding the moment the default applies everywhere, leaving the copy subtly wrong. Keep the
    description true regardless of platform or context.

## Enforcement (self-maintaining)

- **Review:** `/code-review` flags these (Project Conventions list). Renderer changes trigger this
  rule's `src/renderer/**` auto-load; the copy convention on adapter files
  (`src/main/agent/adapters/**`) is caught by the always-on conventions finder instead, which runs
  regardless of which files changed.
- **Test (inline-SVG allowlist only):** `tests/unit/branding-assets.test.ts` asserts which
  branding asset each of the three branding exemptions imports, so the allowlist above is
  anchored to real imports rather than being a list that drifts. For the drawn exemption it
  asserts the file draws an `<svg>`, names this rule, and holds no hex color, animation, or
  transition. It also fails when the Icons bullet above names a file the test does not list, or
  the test lists one the bullet does not name. It does not detect a NEW inline `<svg>`
  elsewhere; that stays review-caught.
- **Test (text selection):** `tests/unit/clickable-control-select-none.test.ts` parses the TSX AST
  under `src/renderer/**` and fails on a non-`button` element with an `onClick` and an action cursor
  whose className lacks `select-none`, unless it carries a `// select-none-ok: <reason>` marker. It
  parses rather than matching `<Tag ...>` with a regex, which truncates at the `>` inside
  `onClick={() => ...}` and so misses exactly the clickable elements. Two things keep it from
  passing vacuously: it pins the known exempt sites, so a parser change that stops resolving JSX is
  caught, and it drives the detector over known-bad source, so an `inScope` that stops matching is
  caught too. Runs in CI via `npm run test:unit`.
- **Test (hover is not selected):** `tests/unit/hover-not-selected.test.ts` scans every renderer
  `.ts` and `.tsx` for a class ternary whose unselected branch hovers to the very fill its selected
  branch rests on, and fails on a new one. The five files that had the shape before the rule are
  listed there by count, unclassified, and the list only shrinks. It drives its detector over
  known-bad source. It cannot see a selected state kept in a lookup table or built from several
  expressions, so those are review's. `tests/ui/app-rail.spec.ts` hovers an unlit rail item and
  asserts its settled look differs from the lit item's. Runs in CI via `npm run test:unit`.
- **Test (no CircleDashed):** `tests/unit/no-circle-dashed.test.ts` reads every renderer `.ts` and
  `.tsx` and fails on a `lucide-react` import of `CircleDashed` (or its `Icon` and `Lucide`
  aliases) and on the registry name `circle-dashed`. It drives its detector over known source
  first. Runs in CI via `npm run test:unit`.
- **Test (one icon, one story):** `tests/unit/icon-stories.test.ts` holds `ICON_STORIES`, each
  settled icon with its story and the exact renderer files that import it, and fails when a file
  outside an icon's list imports it (a look-alike counts) or a listed file stops importing it. A
  new site picks another glyph or joins the story by adding its file. It drives its detector over
  known source first. An icon not yet in the list is unguarded, so a new glyph with a story of its
  own is review's until someone adds it. Runs in CI via `npm run test:unit`.
- **Test (no edge stripes):** `tests/unit/no-edge-stripes.test.ts` parses every renderer `.ts`
  and `.tsx` and fails on a string or template literal that pairs a left or right border 2px or
  wider with a border color, on a one-side inset shadow bar (inline or `shadow-[inset_...]`), and
  on an inline `borderLeft` / `borderRight` style 2px or wider, naming each `file:line`. A
  template is read whole, so a width in its text and a color in a nested ternary count together.
  It drives its detector over the three pre-rule sites and known-good rings and dividers. It does
  not read `index.css`. Runs in CI via `npm run test:unit`.
- **Test (chrome rows at the floor):** `tests/ui/toolbar-narrow-window.spec.ts` seeds a 400px
  project panel, drives the board and backlog toolbars at 964x600 with the panel both open and
  closed, and sweeps every width across the ladder. It asserts four things, all read inside
  `page.evaluate` and all relative rather than pixel-exact: the row's tallest control keeps its
  height between a wide viewport and the floor (a wrapped label is the only thing that can grow it;
  the row itself is held to the toolbar line's 51px, so its own height cannot show a wrap), no
  control's right edge passes the row's content edge, the search field keeps a coarse minimum
  width, and the title bar's project name never reaches the icon cluster. It also asserts the
  labels ARE text at full width, which is what stops the whole spec passing vacuously: a step
  that never lets go leaves the row permanently icon-only, and an icon-only row trivially fits.
  The toolbar cases run again in Russian, the longest language measured, because a ladder sized
  on English passed every English case while Russian squeezed the search between two steps. They
  find controls by test id, and prove the catalog loaded by `<html lang>` and the absence of the
  English action, so a later correction to a translation cannot break them. `toolbar-collapse.test.ts`
  pins the step choice itself.

  **There is deliberately no static check here, and this is the gap.** Whether a row clips needs
  the runtime tree, so a scan cannot express it; the spec above is the only guard, and a new
  persistent chrome row is not covered until someone adds it there.
- The remaining bullets have no dedicated mechanical test yet. Candidate future checks: a scan for
  raw `<select>` and for `text-[10px]` (or smaller) under `src/renderer/`; a scan of
  `SETTINGS_REGISTRY` label/description fields for raw hex / byte-code literals (`0x`, `\x`, `\u`,
  `U+`); a scan of `settings/tabs/**` for a raw text `<input>` carrying `INPUT_CLASS` that is not
  one of the exempt fields above, which is the check that would make the `SettingTextInput` bullet
  self-maintaining rather than review-only.

## Scope

Renderer UI under `src/renderer/`. Does not govern marketing capture fixtures
(`tests/captures/`), which intentionally use their own font sizing for screenshots. The copy
convention also applies to adapter-authored setting copy in `src/main/agent/adapters/**`, reviewed
the same way when adapter files change.
