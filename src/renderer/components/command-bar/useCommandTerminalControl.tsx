import { useLingui } from '@lingui/react/macro';
import { LoaderCircle } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { selectCommandTerminalSummary, type CommandTerminalTone } from '../../stores/session-store/transient-session-slice';
import { IconSlot } from '../IconSlot';
import { commandTerminalSummaryLabel } from '../sidebar/project-sidebar/command-terminal-summary-label';
import { CommandTerminalIcon } from './CommandTerminalIcon';

export interface CommandTerminalControl {
  /** What the open project's terminals are doing, the most urgent one first. */
  tone: CommandTerminalTone;
  /** How many of them run. */
  count: number;
  /** A press is waiting for main to bring terminals back after a restart. */
  opening: boolean;
  /** What the terminals are doing, or what the next press does. */
  tip: string;
  /** The shortcut the tip draws, while a press of it would open the panel. */
  keys: string | undefined;
}

/**
 * What a control that opens the Command Terminal says about it. The toolbar's
 * button and the app rail's Terminal item both read it, so the two cannot
 * disagree.
 *
 * The count and tone come from the shared selector each project row uses. It
 * returns a fresh object whenever a terminal runs, so it is compared shallowly:
 * one pass over the sessions per store update, and a re-render only when the
 * tone or the count changes.
 */
export function useCommandTerminalControl(panelOpen: boolean): CommandTerminalControl {
  const { t } = useLingui();
  const currentProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  const opening = useSessionStore((state) => state.commandBarOpening);
  const { tone, count } = useSessionStore(
    useShallow((state) => selectCommandTerminalSummary(state.sessions, state.sessionActivity, currentProjectId)),
  );
  const tip = opening
    ? t`Resuming terminals...`
    : panelOpen
      ? t`Hide Command Terminal`
      : count > 0
        ? commandTerminalSummaryLabel(count, tone)
        : t`No terminals running`;
  return { tone, count, opening, tip, keys: panelOpen || opening ? undefined : 'commandBar.toggle' };
}

interface CommandTerminalControlMarkProps {
  control: CommandTerminalControl;
  size: number;
  /** Two of these are on screen at once, so each names its parts: `<prefix>-icon` and `<prefix>-opening`. */
  testIdPrefix: string;
}

/**
 * The control's glyph: the terminal mark in the tone of its terminals, or a
 * spinner while the panel waits for main to bring terminals back after a
 * restart. The slot keeps a click that lands as the glyph swaps.
 */
export function CommandTerminalControlMark({ control, size, testIdPrefix }: CommandTerminalControlMarkProps) {
  return (
    <IconSlot size={size} className="shrink-0">
      {control.opening
        ? <LoaderCircle size={size - 2} className="animate-spin" data-testid={`${testIdPrefix}-opening`} />
        : <CommandTerminalIcon tone={control.tone} size={size} testId={`${testIdPrefix}-icon`} />}
    </IconSlot>
  );
}
