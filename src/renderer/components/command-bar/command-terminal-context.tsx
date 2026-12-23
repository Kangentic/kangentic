/**
 * Context for the command-terminal window layer. Carries the layer-level actions
 * down to a command-terminal WINDOW: "hide" (Ctrl+Shift+P / the panel-close
 * combo / backdrop click), "resume beside" for a resume the window cannot
 * take in place, "start in next slot" for a start whose slot was taken, and "show
 * landed start" for a start that outlived its window, without the window needing to know how the layer is mounted (or importing it). React
 * context crosses the window-manager's body portal, so a provider above the
 * layer reaches the portaled `CommandTerminalWindow`.
 */

import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';

export interface CommandTerminalLayerContextValue {
  /** Hide the whole command-terminal layer (keeps every PTY alive; reopening
   *  reattaches). Driven by Ctrl+Shift+P / the panel-close combo / backdrop click.
   *  Never by Escape, which the terminal keeps for the agent. */
  hideLayer: () => void;
  /** Resume an earlier conversation in a new terminal beside the others. */
  resumeBeside: (agentSessionId: string) => void;
  /** Move a window's start, refused because another terminal took its slot, to the
   *  next free slot. */
  startInNextSlot: (start: RefusedCommandTerminalStart) => NextSlotOutcome;
  /** Give a start that landed its window, when a reopen closed the one it began in
   *  and the panel shows other terminals. Nothing to do while it still has one. */
  showLandedStart: (projectId: string, slot: string) => void;
}

/** Whether a refused start moved, or why it could not: every slot is taken, or the panel
 *  went (hidden, or showing another project), which has no window to move the start to. */
export type NextSlotOutcome = 'moved' | 'no-slot' | 'panel-gone';

/** A start main refused because another terminal holds the slot it asked for. */
export interface RefusedCommandTerminalStart {
  windowId: string;
  slot: string;
  /** The Earlier conversation it was to resume, if any. */
  resumeAgentSessionId: string | undefined;
  /** The prompt picked in the toolbar's Prompts menu that it was to open with, if any. */
  boardPromptId: string | undefined;
}

const CommandTerminalLayerContext = createContext<CommandTerminalLayerContextValue | null>(null);

export function CommandTerminalLayerProvider({
  hideLayer,
  resumeBeside,
  startInNextSlot,
  showLandedStart,
  children,
}: {
  hideLayer: () => void;
  resumeBeside: (agentSessionId: string) => void;
  startInNextSlot: (start: RefusedCommandTerminalStart) => NextSlotOutcome;
  showLandedStart: (projectId: string, slot: string) => void;
  children: ReactNode;
}) {
  // Memoize so the context value keeps a stable identity across re-renders and
  // does not re-render every `useCommandTerminalLayer()` consumer (the heavy
  // `CommandTerminalWindow`) whenever a parent re-renders.
  const value = useMemo<CommandTerminalLayerContextValue>(
    () => ({ hideLayer, resumeBeside, startInNextSlot, showLandedStart }),
    [hideLayer, resumeBeside, startInNextSlot, showLandedStart],
  );
  return (
    <CommandTerminalLayerContext.Provider value={value}>
      {children}
    </CommandTerminalLayerContext.Provider>
  );
}

export function useCommandTerminalLayer(): CommandTerminalLayerContextValue {
  const value = useContext(CommandTerminalLayerContext);
  if (!value) {
    throw new Error('useCommandTerminalLayer must be used within a CommandTerminalLayerProvider');
  }
  return value;
}
