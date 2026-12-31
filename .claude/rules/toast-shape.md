---
paths:
  - "src/renderer/**"
---
# Rule: every toast is a title over one line, timed or persistent

The app raised 161 toasts in nine shapes before the redesign: one-line toasts and two-line ones, an
action as an inline link on some and a button on others, buttons on toasts that closed in four
seconds while the user reached for them, and "Failed to", "Could not" and "Couldn't" for the same
kind of failure. A card that took clicks with nothing to do on them once swallowed the Board
Manager's Save. `addToast` (`stores/toast-store.ts`) now takes one shape, and the type holds it.

## The rule

- **A toast reports what the user cannot otherwise see.** When an action's result already shows
  where the user is looking, the screen is the confirmation and no success toast follows: a message
  sent to a running agent appears in its terminal, so it gets no "Sent" toast. A toast is for an
  outcome that happens out of sight (a message held for an agent that is not running yet, work in
  another project or a closed window) and for every failure.
- **Every toast has a `title` and a body (`message`).** The title says what happened in a few
  words (a translated title that runs past the 380px card wraps to a second line instead of
  being cut off); the body gives the task, the place or the detail, as one sentence that fits one line at
  the card's 380px width. Only a task or file name may make it wrap. A reason main or the error
  wrote may follow as a second sentence (`asSentence`). A failure's title says what did not
  happen, most often "Couldn't ..." ("Couldn't resume session", "Automation failed"), and its body
  is the reason.
- **A failure main reported says so in one fixed line, drawn only by the toast.** When main sent
  the failure's report to Sentry in this run (`wasSentToErrorReporting`, carried to the renderer
  by the IPC wrap's marker), the card draws "This issue has been automatically reported to
  Kangentic" under a hairline below the body, with a bug icon in the card's color. A call site
  never writes that text: it passes `reported` (`ipcFailureToastFields(error)` for a rejected IPC
  call), and `ToastItem` draws the line. A refusal, an expected failure, a capped key and a run
  with error reporting off never get it. The line promises no fix, takes no click and has no tip.
  It is the one line a toast may carry beyond its title and body.
- **A timed toast carries no button.** It closes on its own (`durationMs`, the Notifications
  setting by default), and a button on it can leave while the user reaches for it. When the toast
  is about one thing, give it `onOpen`: the card opens that thing (a task through
  `openTaskFromNotification`, a list, a workflow, a folder) on a click.
- **A toast with a button is `persistent: true`.** Its `action` carries a label and an icon
  (`review`, `settings`, `retry`, `update`, `lock`), drawn at the card's bottom right, and an optional
  `tip` for what the label does not say ("Asks for your password"). A persistent toast
  may also have no button (its card opens its subject, or it closes when what it reports ends).
  One with both `onOpen` and a button stays up after its card opens the subject, so the button is
  still there once the user has looked: an automation failure opens its task beside Run again.
- **Change a toast in place with `updateToast`**, never dismiss-and-add for a count that grows.
- **Do not reintroduce a clickable card that opens nothing.** A card without `onOpen` is
  `pointer-events: none` and only its buttons take clicks.
- **Under an open overlay only the X and Copy work.** While a dialog, the settings panel or the
  search palette is open (`useRegisterOpenOverlay`, `utils/overlay-gate.ts`), a toast's card takes no
  click, so a dialog's Save under it still works, and its action button is off and looks disabled,
  since what it does (a restart) can cost the text in the dialog. The X and Copy work and leave focus
  where it was. So the container is never `inert`, which no child can opt out of, and its `z-[65]`
  stays above the `z-[60]` dialogs. A new modal overlay registers in the gate.
- **A press on a toast closes no overlay, window or card.** The card lets the press through, so over
  empty space it lands on the backdrop or the board, and a near miss on the X once closed the dialog
  under it. An overlay that closes on a backdrop click (a full-size image preview included) takes its
  handlers from `useBackdropPress` (`utils/backdrop-press.ts`), never a mousedown check of its own,
  and the press leaves focus in the overlay's field. A task window, and a card that a click outside
  dismisses (the Artifacts view's intro), asks `isPressOnToast` from the same file first. A menu, a
  popover or an empty inline field asks nothing: it closes on any press outside it, a toast
  included, and opening it again costs one click.
- **The countdown is the store's, not a keyframe's.** A timed toast's remaining time lives in the
  toast store (held while the pointer is over it, kept across a Fast Refresh); the bottom line only
  draws it. `.no-motion` zeroes CSS animation durations, so no CSS animation may be the clock.

## Enforcement (self-maintaining)

- **Type system:** `ToastInput` is a union of a timed input (no `action`) and a persistent one, and
  `title` is required on both, so `npm run typecheck` fails a toast without a title or a button on
  a timed toast.
- **Tests:** `tests/unit/toast-store-hmr.test.ts` pins the store (the countdown hold and release,
  `updateToast`, the stack limit that never evicts a persistent toast for a timed one);
  `tests/ui/toast-behavior.spec.ts` pins the card (title over body, the countdown line, the hover
  hold on a click-through card, a card click that opens, a card with a button that stays after it
  opens, the dialog gate including a panel opened by keyboard, the X and Copy over a dialog with the
  field keeping its focus, the X over a dialog portaled to the body, the action button off, a click on
  a toast over each of the four backdrops and over an image preview, the stepped line with
  Animations off, a toast in a pop-out);
  `tests/ui/window-click-outside-close.spec.ts` pins that a click on a toast closes no task window;
  `tests/ui/artifacts-view.spec.ts` pins that closing a toast leaves the intro card up;
  `tests/ui/toast-click-through.spec.ts` pins that a card that opens nothing never eats a click on
  what is under it.
- **Test (reported line):** `tests/unit/toast-reported-fields.test.ts` scans every renderer `.ts`
  and `.tsx` and fails on a toast body built from `describeIpcError` that does not pass
  `reported` (through `ipcFailureToastFields`, `ipcErrorWasReported`, or a helper that returns
  it, such as `sessionToggleFailureToast`), and on the line's text written anywhere but `ToastItem.tsx`. `tests/ui/toast-behavior.spec.ts`
  pins that a reported toast draws the line on one line under its body and an unreported one
  draws none.
- **Review:** the copy (one sentence, one line, "Couldn't") is judgment; `/code-review` checks it
  against [[writing-style]]. Whether a success is already visible on screen is judgment too, so a
  new success toast is review-only: `/code-review` asks where the result shows without it. So is a
  new overlay, window or card that closes on a click outside and uses neither `useBackdropPress` nor
  `isPressOnToast`.

## Scope

Toasts raised in the renderer, the main window's and every pop-out's. Main never raises a toast:
it pushes the facts, and the renderer titles them (a body main composes keeps to one sentence).
