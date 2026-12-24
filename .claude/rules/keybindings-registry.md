---
paths:
  - "src/renderer/**"
  - "src/shared/keybindings/keybindings.ts"
---
# Rule: renderer shortcuts go through the central keybinding registry

Keyboard shortcuts used to be registered ad-hoc as scattered `useEffect` +
`window/document.addEventListener('keydown')` handlers, each hard-coding its own combo inline.
That made shortcuts undiscoverable and uncustomizable, let the same combo silently clash across
files, and meant adding a shortcut touched nothing the settings UI could see. The central
registry (`src/shared/keybindings/keybindings.ts`) is now the single source of truth: handlers read their
combo from it, the Hotkeys settings tab lists and rebinds them, and conflict detection runs over
the same array.

## The rule

- **Declare every renderer shortcut in `KEYBINDINGS`** (`src/shared/keybindings/keybindings.ts`) as one
  `KeybindingDefinition` (id, label, group, scope, defaultCombo, rebindable, and optionally
  terminalUnsafe / devOnly / defaultComboAlt). Action ids are stable and never renamed: user
  overrides key on them.
- **Bind it with `useKeybinding(id, handler, opts)`** (`src/renderer/hooks/useKeybinding.ts`),
  not a hand-rolled `addEventListener('keydown')`. The hook reads the effective combo (override
  or default) live, so a rebind in settings takes effect immediately. Use `opts` for capture
  phase, `document` vs `window` target, `enabled` gating, `when` predicates, and
  preventDefault/stopPropagation.
- **Combos are canonical** (`Mod+Shift+P` form; `Mod` = Cmd on macOS, Ctrl elsewhere). Literal
  `Ctrl` is for terminal SIGINT and for a default whose Cmd form macOS keeps for itself (the cycle
  keys: Cmd+Tab and Cmd+` are the OS's). `Backquote` is the one main key matched by position
  (`KeyboardEvent.code`), since its character changes with the layout. An empty `defaultCombo`
  ships the action unbound: the Hotkeys tab shows "Not set", nothing listens, and `detectConflicts`
  skips it. The Hotkeys tab passes `modIsCtrl` off macOS, so a rebind captured as `Mod+Tab` still
  clashes with a literal `Ctrl+Tab`. Default combos must already be normalized.
- **Three narrow exception families, each kept hand-written on purpose:**
  - The embedded xterm clipboard/SIGINT handlers in `terminal-clipboard.ts` (they live inside
    xterm's own key pipeline, not a window listener). They are registered in `KEYBINDINGS` as
    display-only entries (`rebindable: false, terminalUnsafe: true`) so the panel lists them and
    the conflict checker can warn against them.
  - Structural Escape, in three shapes. A dialog's own dismissal (BaseDialog's Escape), a
    pop-out window's own dismissal (`PopOutWindowFrame`'s bubble-phase Escape closes the OS
    window, guarded so open overlays, DOM windows, and focused text fields keep their Escape;
    in a task's own window `TaskDetailWindow` adds no listener, and an Escape on the Artifacts
    canvas, which this one never hears, closes the window through `onCloseWindow` once nothing is
    left to undo),
    and a TRANSIENT IN-GESTURE cancel that must beat the dialog dismissal to the event: BrowserPane's
    Esc-ends-Mark, `useWindowDrag`'s Esc-cancels-drag, the Command Terminal panel's move and
    resize (`CommandTerminalPanel.tsx`), its rail's edge drag (`useCommandTerminalRail.ts`) and its
    header swap drag (`swap-drag.ts`), and
    `IntentKeyboardSensor`'s document tracker (`src/renderer/utils/intent-keyboard-sensor.ts`),
    which consumes Escape only while a keyboard drag is in flight and the key is aimed at the
    dragged node (see `keyboard-drag-intent.md`). All of them register a
    CAPTURE-phase listener and call `stopImmediatePropagation`, because the focused window closes
    itself on a bubble-phase `document` Escape - without the capture-phase intercept, Escape
    during the gesture closes the window instead of cancelling. Each gates on the gesture being
    in flight and returns early otherwise, so a plain Escape still reaches the dialog. An OPEN
    MENU is the same shape: the comboboxes (`Combobox`, `ModelCombobox`, `FontCombobox`) and
    `BranchPicker` consume Escape while their menu is showing through a capture-phase `document`
    listener registered only while open, since focus may sit on a menu row. A plain
    `stopPropagation` is enough there: the host listeners it must beat are bubble-phase, and a
    stopped event never enters the bubble phase. `stopImmediatePropagation`, which `KebabMenu`
    and the in-gesture cancels call, also silences capture listeners registered later on
    `document` itself, which no combobox menu needs. `LabelInput` does it
    with a React handler on its input, which is complete for it because its suggestions are
    click-only with no keyboard path into them. Without this, `SettingsPanelShell` and
    `BaseDialog`, which both dismiss on a bubble-phase `document` Escape, close the panel or
    dialog under the menu on the same keystroke. `tests/ui/combobox-escape-layering.spec.ts`
    pins it. An OPEN TIP is the same shape at the outermost layer: `Tooltip` adds a capture-phase
    `window` keydown listener only while a tip shows, closes the tip on Escape and calls
    `stopPropagation`, so one press undoes one thing. A `window` capture listener runs before
    every `document` listener, so it beats the menus and dialogs alike. It yields the key, still
    closing the tip, when focus is in a `.xterm` (Escape is the agent interrupt) or a hotkey
    rebind is capturing. `tests/ui/tooltip.spec.ts` pins it. A SELECTED COMMIT in the Changes
    panel is the in-gesture shape held as state: `ChangesPanel` adds a capture-phase `document`
    listener only while a History commit is selected and its window is focused, lets go of the
    commit, and calls `stopImmediatePropagation`, so the same press does not also close the task
    window. It yields through `escapeOwnedElsewhere` (`src/renderer/utils/escape-ownership.ts`,
    the guard `PopOutWindowFrame` uses too) to an open menu or popover, a focused text field, a
    terminal, and Monaco's find widget. `tests/ui/changes-commit-selection-bar.spec.ts` pins it.
    An OPEN TERMINAL FIND BAR is the same shape: `TerminalFindBar` adds a capture-phase `document`
    listener only while open, closes the bar and calls `stopImmediatePropagation`, so the key
    reaches neither the agent nor the task window. It cannot yield through `escapeOwnedElsewhere`,
    because a focused text field and a terminal are the two places it acts. It acts on a key from
    its own `data-terminal-host` pane, and yields to IME composition and an open
    `[data-dismissable-layer]`. `tests/ui/terminal-find-bar.spec.ts` pins it.
    A LIVE LINK PAGE in the Artifacts view is the same shape: `LiveLinkPage` adds a capture-phase
    `document` listener only while the live page shows, leaves live and calls
    `stopImmediatePropagation`, so the press does not also close the task window. It yields
    through `escapeOwnedElsewhere`. A key typed into the page itself never reaches the document,
    so main matches Escape at that guest in `before-input-event` and sends
    `ARTIFACTS_LIVE_LINK_ESCAPE`. `tests/ui/artifacts-view.spec.ts` pins both.
    The Artifacts view's TIMELINE is the same shape while it is open: `ArtifactTimeline` takes
    Escape, Enter and the Left and Right arrows on a capture-phase `document` listener and calls
    `stopImmediatePropagation`, so Escape does not close the task window and Enter does not send.
    It yields through `escapeOwnedElsewhere`, and Enter yields to a focused button. A key typed
    into the canvas reaches it as the viewer's `viewKey` event. `tests/ui/artifacts-view.spec.ts`
    pins it.
    A LIT DRAW OR SELECT TOOL there is the in-gesture shape held as state: `ArtifactsView` adds a
    capture-phase `document` listener while the canvas shows and owns the keys, and one press undoes
    one thing: a note typed at a waiting mark, then the tool, then the live board. With none of them it
    lets the key go, so a popped-out window closes. `pressEscape` (`src/artifact-viewer/viewer.ts`)
    takes a key typed into the canvas. It handles a drag, the Timeline and a live board with no tool
    lit itself, and any other press reaches the view as the viewer's `escape` event. One marked
    `fromBoard` came from a live board, which can forge it, so it never closes the window. A
    held key counts once in both, and in `PopOutWindowFrame`.
    `tests/ui/artifacts-view.spec.ts` and `tests/ui/artifact-viewer-page.spec.ts` pin them.
    TYPED TEXT in a box that Escape clears is the same shape with a React handler on the box's own
    input, as `LabelInput` does: the Command Terminal rail's search (`CommandTerminalRail.tsx`) and
    the Artifacts view's message box (`ArtifactNotesPanel.tsx`). With text typed, Escape clears it
    and calls `stopPropagation`, so the window under it stays open. With the box empty the key goes
    on as before. `tests/ui/artifacts-view.spec.ts` pins the message box.
    Escape is registered display-only as
    `dialog.dismiss` and is not rebindable; none of the three shapes adds an entry, since a
    second entry for the same physical key would only invent a phantom conflict.
  - The description editor's text-formatting combos (`description.bold` / `.italic` / `.link` /
    `.pastePlain`, handled in `DescriptionEditor`'s own `onKeyDown`). They are decisions made
    while already inspecting the keystroke, alongside bare Enter and Tab, against the textarea's
    live selection - a window listener would have to re-derive all of that, and four separate
    `useKeybinding` calls would each re-enter the same handler. Registered display-only
    (`rebindable: false`) so the Hotkeys tab lists them.
- **A link click is not a keybinding.** A click on a link opens the browser the "Click opens links
  in" setting names, and Ctrl or Cmd click opens the other (`utils/link-open.ts`). The two clicks
  are fixed and the setting swaps the browsers, so the registry holds no entry for them and the
  Hotkeys tab lists none. The chips a link's tip draws come from `PLAIN_CLICK_COMBO` and
  `MODIFIED_CLICK_COMBO` through `formatComboSegments`, never from a registry id. Do not add a
  registry entry for a mouse click: nothing listens for one on a window, and a rebindable click
  would have to be captured in a field that also takes clicks. A board card's artifact link is the
  one link that ignores the setting: it always opens the default browser (#1452).
- **New shortcut = one registry entry + one `useKeybinding` call.** It then auto-appears in the
  Hotkeys settings tab and conflict detection with no further wiring.

  Caveat for a display-only entry: `detectConflicts` resolves `rebindable` actions only, so a
  non-rebindable combo is NOT a clash target - a user rebinding onto `Mod+B` is never warned. The
  xterm entries dodge this via `terminalUnsafe`, which feeds the terminal-warn set from all of
  `KEYBINDINGS`; the others rely on the Hotkeys listing alone.

## Enforcement (self-maintaining)

- **Test:** `tests/unit/keybindings-registry.test.ts` scans `src/renderer/**` and fails if any
  `useKeybinding('id', ...)` references an id not in `KEYBINDINGS`; it also locks registry
  hygiene (unique ids, canonical default combos), the terminal-unsafe set, and the
  normalize/scope/conflict/accelerator helpers. Runs in CI via `npm run test:unit`.
- **Review:** `/code-review` flags a hand-rolled `addEventListener('keydown')` for an app
  shortcut that bypasses the registry on renderer changes.

## Scope

Renderer keyboard shortcuts under `src/renderer/`. The xterm clipboard handler and structural
dialog Escape handling are the documented exceptions above. Main-process accelerators (the
global-shortcut availability probe in `handlers/system.ts`) consume the registry's
`comboToAccelerator` but are not themselves `useKeybinding` consumers. A key typed into a Browser
pane's page never reaches the app's document, so main matches Mark at the
guest (`guestShortcutFor`, `src/shared/browser/browser-pane-guest-shortcuts.ts`) through the renderer's
own matcher (`src/shared/keybindings/keyboard-combo-match.ts`). It reads no user overrides, so only a
`rebindable: false` entry may join that list, which `browser-pane-guest-shortcuts.test.ts` pins.
