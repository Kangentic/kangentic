import type { CommandTerminalTone } from '../../../stores/session-store/transient-session-slice';
import type { ProjectPausedTask } from '../../../../shared/types';
import { SidebarActivityCounts } from './SidebarActivityCounts';
import { SidebarCommandTerminalIndicator } from './SidebarCommandTerminalIndicator';
import { SidebarPausedCount } from './SidebarPausedCount';
import { pausedCountFits } from './sidebar-counts';

/** The Command Terminals a row counts, and where a click on them goes. */
export interface RowTerminals {
  projectId: string;
  /** What the count belongs to: the project, or the folded group. */
  ownerName: string;
  count: number;
  tone: CommandTerminalTone;
  onOpen: (projectId: string) => void;
}

export interface SidebarRowCountsProps {
  idleCount: number;
  thinkingCount: number;
  /** Null on a board's row, since Command Terminals are the project's. */
  terminals: RowTerminals | null;
  pausedTasks: readonly ProjectPausedTask[];
}

/**
 * A row's counts in the one order every row uses: idle, working, terminals,
 * paused. At most three show, so with the first three all present the paused
 * cards move to the tip on the agent counts.
 */
export function SidebarRowCounts({ idleCount, thinkingCount, terminals, pausedTasks }: SidebarRowCountsProps) {
  const pausedFits = pausedCountFits({ idleCount, thinkingCount, terminalCount: terminals?.count ?? 0 });
  return (
    <>
      <SidebarActivityCounts
        thinkingCount={thinkingCount}
        idleCount={idleCount}
        hiddenPausedTasks={pausedFits ? undefined : pausedTasks}
      />
      {/* AFTER the counts, so the envelope and spinner stay `.first()` for the specs that
          resolve them by position. */}
      {terminals && (
        <SidebarCommandTerminalIndicator
          projectId={terminals.projectId}
          projectName={terminals.ownerName}
          count={terminals.count}
          tone={terminals.tone}
          onOpen={terminals.onOpen}
        />
      )}
      {/* Last and in gray: paused is the one state at rest that waits on nobody. Hidden below
          a 280px list. */}
      {pausedFits && <SidebarPausedCount pausedTasks={pausedTasks} />}
    </>
  );
}
