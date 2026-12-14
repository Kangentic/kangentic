import { useMemo, useState, useRef, useCallback, useEffect, useLayoutEffect, memo, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Search, Copy, ChevronRight, ChevronDown, GitBranch, ArrowDownUp, ListTree, List, ArrowsToAxisDashedHorizontal, ArrowsFromAxisDashedHorizontal, FolderOpen, ExternalLink, Check, History, LoaderCircle, AppWindow, Plus, Minus, Undo2 } from 'lucide-react';
import { useConfigStore } from '../../../../stores/config-store';
import { BaseKindIcon } from './BaseKindIcon';
import { AheadBehindCounts, ProjectFolderChip } from './BranchContextParts';
import type { AppConfig, ChangesFileGroup, GitBranchSummaryResult, GitDiffFileEntry, GitDiffStatus, GitFileHistoryCommit } from '../../../../../shared/types';
import type { LiveChangesScope } from './changes-scope';
import type { DiscardRestoresTo } from '../../git/useStagingActions';
import { formatRelativeTime } from '../../../../lib/datetime';
import { useToastStore } from '../../../../stores/toast-store';
import { OverlayPopover } from '../../../OverlayPopover';
import { usePopoverPosition } from '../../../../hooks/usePopoverPosition';
import { CountBadge } from '../../../CountBadge';
import { Tooltip } from '../../../Tooltip';
import { tipLabel } from '../../../../utils/tooltip';
import { FILE_STATUS_CONFIG } from './file-status';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../../i18n/translate';
import type { LocalizedText } from '../../../../../shared/i18n/text';

/** Diff scope options for the segmented control. Staged is a group inside Working, not a scope. */
const SCOPE_OPTIONS: { value: LiveChangesScope; label: LocalizedText }[] = [
  { value: 'working', label: msg({ message: 'Working', context: 'git area' }) },
  { value: 'branch', label: msg({ message: 'Branch', context: 'git area' }) },
];

/** The Working groups' headers, Staged Changes first. */
const GROUP_LABELS: Record<ChangesFileGroup, LocalizedText> = {
  staged: msg`Staged Changes`,
  changes: msg`Changes`,
};

/** Rows picked with Ctrl/Cmd-click or Shift-click, all in one Working group. */
export interface PickedFiles {
  group: ChangesFileGroup;
  paths: readonly string[];
}

/** What the file list can do to the checkout. Absent where nothing can be staged (Branch, history, a completed task). */
export interface FileTreeStaging {
  busy: boolean;
  disabledReason: string | null;
  stage: (paths: readonly string[] | 'all', staged: boolean) => void;
  requestDiscard: (path: string, restoresTo: DiscardRestoresTo) => void;
}

/** One list the tree draws: the whole diff (no group), or one Working group. */
interface FileSection {
  group: ChangesFileGroup | null;
  files: GitDiffFileEntry[];
}

interface FileTreePanelProps {
  /** The diff's files. In the Working view these are the Changes group. */
  files: GitDiffFileEntry[];
  /**
   * The Staged Changes group, which turns on the Working view's two groups.
   * Null for every other view (Branch, a commit, a completed task).
   */
  stagedFiles?: GitDiffFileEntry[] | null;
  selectedFile: string | null;
  /** The group the selected file was picked from, in the Working view. */
  selectedGroup?: ChangesFileGroup;
  /** `group` is the Working group the row is in, absent outside the Working view. */
  onSelect: (filePath: string, group?: ChangesFileGroup) => void;
  /** Rows picked for a stage or unstage of several files. Working view only. */
  pickedFiles?: PickedFiles | null;
  onPickFiles?: (picked: PickedFiles | null) => void;
  /** Stage, unstage and discard. Working view only. */
  staging?: FileTreeStaging | null;
  totalInsertions: number;
  totalDeletions: number;
  /** Live branch context (name, ahead/behind) shown in the header. */
  branchSummary?: GitBranchSummaryResult | null;
  /** Whether to render the built-in branch header (branch + base +
   *  ahead/behind). The task-detail embed shows this context in the shared surface
   *  header instead, so it passes false to avoid duplicating the row. Default true
   *  (standalone dialog / command-terminal embed, which have no surface header). */
  showBranchHeader?: boolean;
  /** The checkout is a task's project folder, since the task has no worktree: the branch row leads with a chip saying so. */
  showsProjectFolder?: boolean;
  /**
   * The selected commit's bar, shown in the slot the scope control holds, in
   * its own wrapper and padding: while a commit is selected the scope control
   * is hidden and this takes its place at its height, so closing it moves
   * nothing below.
   */
  selection?: ReactNode;
  /** Paths the user has marked "viewed" (their rows dim). */
  viewedFiles: Set<string>;
  /** Toggle a file's "viewed" mark. */
  onToggleViewed: (filePath: string) => void;
  /** Current diff scope (working / branch). */
  scope?: LiveChangesScope;
  /** Change the diff scope. */
  onScopeChange?: (scope: LiveChangesScope) => void;
  /** Base branch name, shown beside the branch name as a badge (the full
   *  "based on" / "off" sentence lives in the badge's hover tooltip, not the
   *  visible text). Only meaningful alongside `branchSummary`. */
  baseLabel?: string;
  /** Whether `baseLabel` reflects a custom (non-default) base branch - the
   *  more surprising case, rendered with a stronger accent tone than the
   *  default-base case so it actually draws the eye. */
  baseLabelCustom?: boolean;
  /** What the base names: a tag or a commit draws its icon in the badge. */
  baseLabelKind?: 'branch' | 'tag' | 'commit';
  /** Whether the first file-list fetch has settled. Before it has, an empty
   *  list renders skeleton rows rather than the settled "0 files" empty shape
   *  (which would otherwise flash a false negative during the initial load).
   *  Default true so mounts that manage no loading state are unaffected. */
  loaded?: boolean;
  /** Worktree directory, used to resolve a file's absolute path for OS actions. */
  worktreePath?: string;
  /** Project directory, the fallback base when there is no worktree. */
  projectPath?: string;
  /** Fires when the user picks a commit from a file's "View history" popover -
   *  jumps the Changes panel to that file's diff at that commit. */
  onSelectHistoryCommit?: (filePath: string, commit: GitFileHistoryCommit) => void;
  /** When provided, a file row can detach its diff into a dedicated OS window
   *  (double-click, and the context menu's "Open in new window"). Absent for
   *  hosts with no task identity (the command-terminal embed). */
  onOpenInNewWindow?: (filePath: string) => void;
}

const STATUS_CONFIG = FILE_STATUS_CONFIG;

// Row height in px for the virtualized list
const ROW_HEIGHT = 26;
// Extra rows rendered above/below the viewport for smooth scrolling
const OVERSCAN = 5;

// ---------------------------------------------------------------------------
// Directory tree building
// ---------------------------------------------------------------------------

interface DirectoryNode {
  name: string;
  fullPath: string;
  children: DirectoryNode[];
  files: GitDiffFileEntry[];
}

function buildDirectoryTree(files: GitDiffFileEntry[]): DirectoryNode {
  const root: DirectoryNode = { name: '', fullPath: '', children: [], files: [] };

  for (const file of files) {
    const parts = file.path.split('/');
    let current = root;

    for (let index = 0; index < parts.length - 1; index++) {
      const dirName = parts[index];
      let child = current.children.find((existingChild) => existingChild.name === dirName);
      if (!child) {
        child = {
          name: dirName,
          fullPath: parts.slice(0, index + 1).join('/'),
          children: [],
          files: [],
        };
        current.children.push(child);
      }
      current = child;
    }

    current.files.push(file);
  }

  return compactTree(root);
}

/** Compact single-child directories (like VS Code) */
function compactTree(node: DirectoryNode): DirectoryNode {
  node.children = node.children.map(compactTree);

  while (node.children.length === 1 && node.files.length === 0) {
    const child = node.children[0];
    node.name = node.name ? `${node.name}/${child.name}` : child.name;
    node.fullPath = child.fullPath;
    node.children = child.children;
    node.files = child.files;
  }

  return node;
}

// ---------------------------------------------------------------------------
// File sorting
// ---------------------------------------------------------------------------

// Derived, not restated: a future widening of the config union is then a type
// error here instead of a silently missing sort option.
type FileSortMode = AppConfig['diffFileSort'];

/** The sort menu's options (single-select; the current mode gets a check). */
const SORT_OPTIONS: { value: FileSortMode; label: LocalizedText }[] = [
  { value: 'name', label: msg({ message: 'Name', context: 'column header' }) },
  { value: 'status', label: msg({ message: 'Status', context: 'column header' }) },
  { value: 'size', label: msg({ message: 'Size', context: 'column header' }) },
  { value: 'ext', label: msg({ message: 'Extension', context: 'column header' }) },
];

/** The sort button's tip and name, one whole sentence per key (a translation may
 *  not build "by ..." from the option's label). */
const SORT_TIPS: Record<FileSortMode, LocalizedText> = {
  name: msg`Sort: by name`,
  status: msg`Sort: by status`,
  size: msg`Sort: by size`,
  ext: msg`Sort: by extension`,
};

// Status grouping order for "by status": additions, then untracked, modified,
// renamed, copied, and deletions last.
const STATUS_SORT_RANK: Record<GitDiffStatus, number> = { A: 0, U: 1, M: 2, R: 3, C: 4, D: 5 };

/** A file's extension for the 'ext' sort ('' for no dot, so extensionless files group first). */
function fileExtension(filePath: string): string {
  const basename = filePath.split('/').pop() ?? filePath;
  const dotIndex = basename.lastIndexOf('.');
  return dotIndex > 0 ? basename.slice(dotIndex + 1).toLowerCase() : '';
}

function compareFiles(a: GitDiffFileEntry, b: GitDiffFileEntry, sort: FileSortMode): number {
  if (sort === 'status') {
    const byStatus = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
    if (byStatus !== 0) return byStatus;
  } else if (sort === 'size') {
    const bySize = (b.insertions + b.deletions) - (a.insertions + a.deletions); // largest first
    if (bySize !== 0) return bySize;
  } else if (sort === 'ext') {
    const byExtension = fileExtension(a.path).localeCompare(fileExtension(b.path));
    if (byExtension !== 0) return byExtension;
  }
  return a.path.localeCompare(b.path); // name sort, and the tiebreak for the others
}

/** Sort a directory tree in place: files by the chosen mode, directories by name. */
function sortDirectoryTree(node: DirectoryNode, sort: FileSortMode): DirectoryNode {
  node.files.sort((a, b) => compareFiles(a, b, sort));
  node.children.sort((a, b) => a.name.localeCompare(b.name));
  node.children.forEach((child) => sortDirectoryTree(child, sort));
  return node;
}

// ---------------------------------------------------------------------------
// Flatten tree into virtualized rows
// ---------------------------------------------------------------------------

interface FlatDirectoryRow {
  kind: 'directory';
  key: string;
  name: string;
  fullPath: string;
  /** The folder's open state key: its path within its group, so each group folds on its own. */
  expansionKey: string;
  depth: number;
  hasChildren: boolean;
}

interface FlatFileRow {
  kind: 'file';
  key: string;
  file: GitDiffFileEntry;
  depth: number;
  /** The Working group the row is in; null outside the Working view. */
  group: ChangesFileGroup | null;
}

/** A Working group's header: "Staged Changes" or "Changes", its count, and Stage all / Unstage all. */
interface FlatSectionRow {
  kind: 'section';
  key: string;
  group: ChangesFileGroup;
  count: number;
}

/** A folder's open state key within its group. */
function expansionKeyOf(group: ChangesFileGroup | null, fullPath: string): string {
  return `${group ?? ''}:${fullPath}`;
}

/** Status group header (flat mode + status sort only): "Modified (12)" section
 *  rows carrying the scanning value of a status column without table machinery. */
interface FlatGroupRow {
  kind: 'group';
  key: string;
  status: GitDiffStatus;
  count: number;
}

type FlatRow = FlatDirectoryRow | FlatFileRow | FlatGroupRow | FlatSectionRow;

/** A file row's key, unique across the two Working groups (a file can be in both). */
function fileRowKey(group: ChangesFileGroup | null, filePath: string): string {
  return group ? `file:${group}:${filePath}` : `file:${filePath}`;
}

function flattenTree(
  node: DirectoryNode,
  depth: number,
  expandedPaths: Set<string>,
  result: FlatRow[],
  group: ChangesFileGroup | null,
): void {
  // Render directory header (skip root which has no name)
  if (node.name) {
    const expansionKey = expansionKeyOf(group, node.fullPath);
    result.push({
      kind: 'directory',
      key: group ? `dir:${group}:${node.fullPath}` : `dir:${node.fullPath}`,
      name: node.name,
      fullPath: node.fullPath,
      expansionKey,
      depth,
      hasChildren: node.children.length > 0 || node.files.length > 0,
    });

    // If not expanded, skip children
    if (!expandedPaths.has(expansionKey)) return;
  }

  const childDepth = node.name ? depth + 1 : depth;

  for (const file of node.files) {
    result.push({
      kind: 'file',
      key: fileRowKey(group, file.path),
      file,
      depth: childDepth,
      group,
    });
  }

  for (const child of node.children) {
    flattenTree(child, childDepth, expandedPaths, result, group);
  }
}

// ---------------------------------------------------------------------------
// Memoized row components
// ---------------------------------------------------------------------------

/** Status section header (flat + status sort). GitHub's section-boundary
 *  treatment: the header is a LABEL, not an item - small uppercase muted text
 *  with no leading icon (the icon is what made it read as a file row), a
 *  hairline rule at the section's top edge, and the label bottom-aligned so
 *  the air above it belongs to the boundary. Status color stays on the file
 *  rows below, which keep the interactive styling (hover, selection). */
const GroupRowView = memo(function GroupRowView({ row, first }: { row: FlatGroupRow; first: boolean }) {
  const statusConfig = STATUS_CONFIG[row.status];
  return (
    <div
      className={`flex w-full items-end gap-1.5 px-2 pb-1 select-none ${first ? '' : 'border-t border-edge-subtle'}`}
      style={{ height: ROW_HEIGHT }}
      data-testid="changes-group-row"
      data-status={row.status}
    >
      {/* The label and its count center on each other, while the pair stays
          bottom-aligned with the boundary. */}
      <span className="inline-flex items-center gap-1.5 text-fg-faint">
        <span className="text-[11px] font-semibold uppercase tracking-wider leading-none">
          {translateText(statusConfig.label)}
        </span>
        <CountBadge count={row.count} variant="tinted" size="pill" testId="changes-group-count" />
      </span>
    </div>
  );
});

/** A Working group's header: the same label look as a status section, with
 *  its whole-group action at the right edge, always visible. */
const SectionRowView = memo(function SectionRowView({
  row,
  first,
  staging,
}: {
  row: FlatSectionRow;
  first: boolean;
  staging: FileTreeStaging | null;
}) {
  const { t } = useLingui();
  const staged = row.group === 'staged';
  const actionLabel = staged ? t`Unstage all` : t`Stage all`;
  const disabledReason = staging?.disabledReason ?? null;
  return (
    <div
      className={`flex w-full items-end gap-1.5 pl-2 pr-1 pb-0.5 select-none ${first ? '' : 'border-t border-edge-subtle'}`}
      style={{ height: ROW_HEIGHT }}
      data-testid="changes-section-row"
      data-group={row.group}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 pb-0.5 text-fg-faint">
        <span className="truncate text-[11px] font-semibold uppercase tracking-wider leading-none">
          {translateText(GROUP_LABELS[row.group])}
        </span>
        <CountBadge count={row.count} variant="tinted" size="pill" testId="changes-section-count" />
      </span>
      {staging && (
        <Tooltip label={tipLabel({ disabled: disabledReason !== null, disabledReason, tip: actionLabel })}>
          <button
            type="button"
            onClick={() => staging.stage('all', !staged)}
            disabled={disabledReason !== null || staging.busy}
            aria-label={actionLabel}
            data-testid={staged ? 'changes-unstage-all' : 'changes-stage-all'}
            className="ml-auto flex-shrink-0 rounded p-1 text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-muted"
          >
            {staged ? <Minus size={14} /> : <Plus size={14} />}
          </button>
        </Tooltip>
      )}
    </div>
  );
});

const DirectoryRowView = memo(function DirectoryRowView({
  row,
  expanded,
  onToggle,
}: {
  row: FlatDirectoryRow;
  expanded: boolean;
  onToggle: (expansionKey: string) => void;
}) {
  return (
    <button
      onClick={() => onToggle(row.expansionKey)}
      data-testid="changes-directory-row"
      className="flex items-center gap-1 w-full px-2 text-xs text-fg-muted hover:bg-surface-raised/50 transition-colors"
      style={{ paddingLeft: `${row.depth * 12 + 8}px`, height: ROW_HEIGHT }}
    >
      {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      <span className="font-medium truncate">{row.name}/</span>
    </button>
  );
});

const FileRowView = memo(function FileRowView({
  row,
  isSelected,
  isPicked,
  viewed,
  flat,
  onRowClick,
  onToggleViewed,
  onContextMenu,
  onOpenInNewWindow,
}: {
  row: FlatFileRow;
  isSelected: boolean;
  /** Picked with Ctrl/Cmd-click or Shift-click for a stage of several files. */
  isPicked: boolean;
  viewed: boolean;
  flat: boolean;
  onRowClick: (row: FlatFileRow, event: ReactMouseEvent) => void;
  onToggleViewed: (filePath: string) => void;
  onContextMenu: (row: FlatFileRow, event: ReactMouseEvent) => void;
  onOpenInNewWindow?: (filePath: string) => void;
}) {
  const { t } = useLingui();
  const statusConfig = STATUS_CONFIG[row.file.status];
  const StatusIcon = statusConfig.icon;
  // Flat mode shows the full repo-relative path (no directory rows for context);
  // tree mode shows just the basename since the directory rows supply the path.
  const displayName = flat ? row.file.path : (row.file.path.split('/').pop() ?? row.file.path);
  const statusLabel = translateText(statusConfig.label);
  const filePath = row.file.path;

  return (
    <div
      className={`group flex items-stretch w-full transition-colors ${
        isSelected ? 'bg-accent/15' : isPicked ? 'bg-accent/10' : 'hover:bg-surface-raised/50'
      }`}
      style={{ height: ROW_HEIGHT }}
      data-testid="changes-file-row"
      data-path={row.file.path}
      data-group={row.group ?? undefined}
      data-selected={isSelected}
      data-picked={isPicked}
    >
      <Tooltip label={translateText(msg`${{ statusLabel }}: ${{ filePath }}`)}>
        <button
          onClick={(event) => onRowClick(row, event)}
          // Detach this one file's diff into its own OS window. Both clicks of the
          // double fire onSelect first - selection is idempotent, so that is fine.
          // On the file button only, never the row div (the viewed toggle beside it
          // must not detach).
          onDoubleClick={onOpenInNewWindow ? () => onOpenInNewWindow(row.file.path) : undefined}
          onContextMenu={(event) => onContextMenu(row, event)}
          className={`flex items-center gap-1.5 min-w-0 flex-1 px-2 text-xs transition-opacity duration-150 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent ${
            isSelected ? 'text-fg' : 'text-fg-secondary'
          } ${viewed ? 'opacity-45' : ''}`}
          style={{ paddingLeft: `${row.depth * 12 + 8}px` }}
        >
          <StatusIcon size={12} className={`flex-shrink-0 ${statusConfig.colorClass}`} />
          <span className="truncate">{displayName}</span>
          {!row.file.binary && (row.file.insertions > 0 || row.file.deletions > 0) && (
            // Right-aligned into a fixed-min-width tabular column so the numbers
            // stack scannably down the list (table feel, no table machinery).
            <span className="ml-auto flex-shrink-0 flex items-center justify-end gap-1 min-w-[52px] text-[11px] tabular-nums">
              {row.file.insertions > 0 && <span className="text-green-400">+{row.file.insertions}</span>}
              {row.file.deletions > 0 && <span className="text-red-400">-{row.file.deletions}</span>}
            </span>
          )}
        </button>
      </Tooltip>
      {/* "Viewed" toggle: a reviewed file's row dims. Always visible (not
          hover-only) so the review state is discoverable; subtle until checked. */}
      <Tooltip label={viewed ? t`Mark as not viewed` : t`Mark as viewed`}>
        <button
          type="button"
          onClick={() => onToggleViewed(row.file.path)}
          aria-label={viewed ? t`Mark as not viewed` : t`Mark as viewed`}
          aria-pressed={viewed}
          data-testid="changes-viewed-toggle"
          data-path={row.file.path}
          className="flex-shrink-0 flex items-center px-2"
        >
          <span
            className={`flex items-center justify-center w-3.5 h-3.5 rounded border transition-colors ${
              viewed
                ? 'bg-accent-emphasis border-accent-emphasis text-accent-on'
                : 'border-edge-input text-transparent group-hover:border-fg-muted'
            }`}
          >
            <Check size={10} strokeWidth={3} />
          </span>
        </button>
      </Tooltip>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Virtualized file tree
// ---------------------------------------------------------------------------

function VirtualizedFileTree({
  sections,
  selectedFile,
  selectedGroup,
  pickedFiles,
  viewedFiles,
  sort,
  flat,
  expansionCommand,
  onRowClick,
  onToggleViewed,
  onContextMenu,
  onOpenInNewWindow,
  defaultExpanded,
  staging,
}: {
  /** One section with no group (the whole diff), or the Working view's groups. */
  sections: FileSection[];
  selectedFile: string | null;
  selectedGroup: ChangesFileGroup;
  pickedFiles: PickedFiles | null;
  viewedFiles: Set<string>;
  sort: FileSortMode;
  flat: boolean;
  /** Bump `nonce` to expand (expand: true) or collapse (false) every directory. */
  expansionCommand: { expand: boolean; nonce: number };
  onRowClick: (row: FlatFileRow, event: ReactMouseEvent, orderedRows: FlatFileRow[]) => void;
  onToggleViewed: (filePath: string) => void;
  onContextMenu: (row: FlatFileRow, event: ReactMouseEvent) => void;
  onOpenInNewWindow?: (filePath: string) => void;
  defaultExpanded: boolean;
  staging: FileTreeStaging | null;
}) {
  const trees = useMemo(
    () => sections.map((section) => ({ group: section.group, files: section.files, tree: sortDirectoryTree(buildDirectoryTree(section.files), sort) })),
    [sections, sort],
  );

  // Every directory's open-state key, for default expansion. Keyed per group,
  // so a folder in Staged Changes folds apart from the same folder in Changes.
  const allDirectoryPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const { group, tree } of trees) {
      const collect = (node: DirectoryNode) => {
        if (node.fullPath) paths.add(expansionKeyOf(group, node.fullPath));
        node.children.forEach(collect);
      };
      collect(tree);
    }
    return paths;
  }, [trees]);

  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => defaultExpanded ? new Set(allDirectoryPaths) : new Set<string>(),
  );

  // Expand new directories when the tree changes (new files added by the
  // agent). Adjusted during render, on the render where the directory set
  // first differs from the one last merged (React's "adjusting state when a
  // prop changes" pattern), so the new rows never paint collapsed for a frame.
  const [mergedDirectoryPaths, setMergedDirectoryPaths] = useState(allDirectoryPaths);
  if (allDirectoryPaths !== mergedDirectoryPaths) {
    setMergedDirectoryPaths(allDirectoryPaths);
    if (defaultExpanded) {
      const merged = new Set(expandedPaths);
      let changed = false;
      for (const directoryPath of allDirectoryPaths) {
        if (!merged.has(directoryPath)) {
          merged.add(directoryPath);
          changed = true;
        }
      }
      if (changed) setExpandedPaths(merged);
    }
  }

  // Collapse-all / expand-all: apply when the command nonce changes (not on
  // mount, and not on an unrelated allDirectoryPaths change). Same render-time
  // adjustment; declared after the merge above so a command arriving in the
  // same render wins, as it did when both were effects run in this order.
  const [appliedExpansionNonce, setAppliedExpansionNonce] = useState(expansionCommand.nonce);
  if (expansionCommand.nonce !== appliedExpansionNonce) {
    setAppliedExpansionNonce(expansionCommand.nonce);
    setExpandedPaths(expansionCommand.expand ? new Set(allDirectoryPaths) : new Set<string>());
  }

  const toggleDirectory = useCallback((expansionKey: string) => {
    setExpandedPaths((previous) => {
      const next = new Set(previous);
      if (next.has(expansionKey)) {
        next.delete(expansionKey);
      } else {
        next.add(expansionKey);
      }
      return next;
    });
  }, []);

  const flatRows = useMemo(() => {
    const result: FlatRow[] = [];
    for (const { group, files, tree } of trees) {
      if (group) {
        if (files.length === 0) continue;
        result.push({ kind: 'section', key: `section:${group}`, group, count: files.length });
      }
      if (flat) {
        const sorted = [...files].sort((a, b) => compareFiles(a, b, sort));
        // Flat + status sort: interleave "Modified (12)"-style group headers at
        // each status boundary - the scanning value of TortoiseGit's status
        // column without a table. Not inside a Working group, whose own header
        // already splits the list.
        if (sort === 'status' && !group) {
          let lastStatus: GitDiffStatus | null = null;
          for (const file of sorted) {
            if (file.status !== lastStatus) {
              lastStatus = file.status;
              result.push({
                kind: 'group',
                key: `group:${file.status}`,
                status: file.status,
                count: sorted.filter((candidate) => candidate.status === file.status).length,
              });
            }
            result.push({ kind: 'file', key: fileRowKey(group, file.path), file, depth: 0, group });
          }
          continue;
        }
        for (const file of sorted) result.push({ kind: 'file', key: fileRowKey(group, file.path), file, depth: 0, group });
        continue;
      }
      flattenTree(tree, 0, expandedPaths, result, group);
    }
    return result;
  }, [flat, trees, sort, expandedPaths]);

  // The file rows in screen order, for a Shift-click range.
  const orderedFileRows = useMemo(
    () => flatRows.filter((row): row is FlatFileRow => row.kind === 'file'),
    [flatRows],
  );
  const handleRowClick = useCallback(
    (row: FlatFileRow, event: ReactMouseEvent) => onRowClick(row, event, orderedFileRows),
    [onRowClick, orderedFileRows],
  );
  const pickedSet = useMemo(() => new Set(pickedFiles?.paths ?? []), [pickedFiles]);

  // Virtualization state
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [containerHeight, setContainerHeight] = useState(0);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerHeight(entry.contentRect.height);
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) setScrollTop(container.scrollTop);
  }, []);

  // Calculate visible range with overscan
  const totalHeight = flatRows.length * ROW_HEIGHT;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(flatRows.length, Math.ceil((scrollTop + containerHeight) / ROW_HEIGHT) + OVERSCAN);
  const visibleRows = flatRows.slice(startIndex, endIndex);

  return (
    <div
      ref={scrollContainerRef}
      className="flex-1 overflow-y-auto"
      onScroll={handleScroll}
    >
      <div style={{ height: totalHeight, position: 'relative' }}>
        <div style={{ position: 'absolute', top: startIndex * ROW_HEIGHT, left: 0, right: 0 }}>
          {visibleRows.map((row, index) =>
            row.kind === 'directory' ? (
              <DirectoryRowView
                key={row.key}
                row={row}
                expanded={expandedPaths.has(row.expansionKey)}
                onToggle={toggleDirectory}
              />
            ) : row.kind === 'group' ? (
              <GroupRowView key={row.key} row={row} first={startIndex + index === 0} />
            ) : row.kind === 'section' ? (
              <SectionRowView key={row.key} row={row} first={startIndex + index === 0} staging={staging} />
            ) : (
              <FileRowView
                key={row.key}
                row={row}
                isSelected={selectedFile === row.file.path && (row.group === null || row.group === selectedGroup)}
                isPicked={pickedFiles !== null && row.group === pickedFiles.group && pickedSet.has(row.file.path)}
                viewed={viewedFiles.has(row.file.path)}
                flat={flat}
                onRowClick={handleRowClick}
                onToggleViewed={onToggleViewed}
                onContextMenu={onContextMenu}
                onOpenInNewWindow={onOpenInNewWindow}
              />
            ),
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// File context menu
// ---------------------------------------------------------------------------

interface FileContextMenuState {
  file: GitDiffFileEntry;
  /** The Working group the row is in; null outside the Working view. */
  group: ChangesFileGroup | null;
  x: number;
  y: number;
}

/** The file manager's own name for the reveal item. */
const REVEAL_LABELS: Record<'win32' | 'darwin' | 'other', LocalizedText> = {
  win32: msg`Show in Explorer`,
  darwin: msg`Show in Finder`,
  other: msg`Show in folder`,
};

function revealLabel(): string {
  const platform = window.electronAPI.platform;
  return translateText(REVEAL_LABELS[platform === 'win32' || platform === 'darwin' ? platform : 'other']);
}

const MENU_ITEM_LAYOUT = 'w-full px-3 py-1.5 text-sm text-left hover:bg-surface-hover/40 disabled:opacity-40 disabled:hover:bg-transparent flex items-center gap-2';
const MENU_ITEM_CLASS = `${MENU_ITEM_LAYOUT} text-fg-secondary`;
const DANGER_MENU_ITEM_CLASS = `${MENU_ITEM_LAYOUT} text-red-400`;
const MENU_SEPARATOR = <div className="my-1 h-px bg-edge-subtle" role="separator" />;

/** Right-click menu for a changed file, in four groups: open it (in the OS
 *  default app, or its diff in its own window), stage or unstage it and its
 *  history, copy or reveal its path, and last, in red, discard its changes.
 *  Positioned at the cursor and clamped to the viewport by its measured size;
 *  closes on outside click or Escape. */
function FileContextMenu({
  state,
  worktreePath,
  projectPath,
  staging,
  stageTargets,
  hasStagedEdits,
  onOpenInNewWindow,
  onViewHistory,
  onClose,
}: {
  state: FileContextMenuState;
  worktreePath?: string;
  projectPath?: string;
  /** Stage, unstage and discard, offered in the Working view only. */
  staging: FileTreeStaging | null;
  /** The files Stage or Unstage acts on: the picked rows when the clicked row is one of them. */
  stageTargets: readonly string[];
  /** The file also has staged edits, so a discard goes back to those. */
  hasStagedEdits: boolean;
  onOpenInNewWindow?: () => void;
  onViewHistory?: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const menuRef = useRef<HTMLDivElement>(null);
  const { file, group } = state;
  const [menuSize, setMenuSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const handleClick = (event: globalThis.MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose();
    };
    // Escape closes the MENU, not the window behind it: the task window dismisses itself on a
    // bubble-phase document Escape and this menu is not in the overlay gate, so without the
    // intercept the same press also closed the whole task window (same guard as the sort menu).
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener('mousedown', handleClick, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handleClick, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [onClose]);

  // Measured once it renders, so a menu opened low in the window moves up by its real height.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (menu) setMenuSize({ width: menu.offsetWidth, height: menu.offsetHeight });
  }, []);

  // git paths use '/'; the main process normalizes separators for the OS.
  const base = worktreePath ?? projectPath;
  const absolutePath = base ? `${base}/${file.path}` : file.path;
  // A deleted file no longer exists on disk, so open / reveal are unavailable.
  const existsOnDisk = base !== undefined && file.status !== 'D';

  const margin = 4;
  const menuStyle: CSSProperties = {
    left: Math.max(margin, Math.min(state.x, window.innerWidth - (menuSize?.width ?? 220) - margin)),
    top: Math.max(margin, Math.min(state.y, window.innerHeight - (menuSize?.height ?? 240) - margin)),
  };

  const staged = group === 'staged';
  const canStage = staging !== null && group !== null;
  const stageDisabled = staging === null || staging.disabledReason !== null || staging.busy;
  const targetCount = stageTargets.length;
  const stageLabel = targetCount > 1
    ? (staged
      ? t`${plural(targetCount, { one: 'Unstage # file', other: 'Unstage # files' })}`
      : t`${plural(targetCount, { one: 'Stage # file', other: 'Stage # files' })}`)
    : (staged ? t({ message: 'Unstage', context: 'git action' }) : t({ message: 'Stage', context: 'git action' }));
  // Discard puts back what is on disk, so only a file in Changes has something to discard.
  const canDiscard = canStage && group === 'changes';
  const restoresTo: DiscardRestoresTo = file.status === 'U' ? 'deleted' : hasStagedEdits ? 'staged' : 'commit';

  return (
    <div
      ref={menuRef}
      className="fixed z-50 bg-surface-raised border border-edge rounded-lg shadow-xl py-1 min-w-[200px] overlay-popover-in"
      style={{ ...menuStyle, transformOrigin: 'top left' }}
      data-dismissable-layer
      data-testid="changes-file-context-menu"
    >
      <button
        type="button"
        disabled={!existsOnDisk}
        onClick={() => { window.electronAPI.shell.openPath(absolutePath); onClose(); }}
        className={MENU_ITEM_CLASS}
        data-testid="context-open-file"
      >
        <ExternalLink size={14} className="text-fg-faint" />
        <Trans>Open in editor</Trans>
      </button>
      {onOpenInNewWindow && (
        <button
          type="button"
          onClick={onOpenInNewWindow}
          className={MENU_ITEM_CLASS}
          data-testid="context-open-new-window"
        >
          <AppWindow size={14} className="text-fg-faint" />
          <Trans>Open in new window</Trans>
        </button>
      )}
      {(canStage || onViewHistory) && MENU_SEPARATOR}
      {canStage && (
        <button
          type="button"
          disabled={stageDisabled}
          onClick={() => { staging?.stage(stageTargets, !staged); onClose(); }}
          className={MENU_ITEM_CLASS}
          data-testid={staged ? 'context-unstage' : 'context-stage'}
        >
          {staged ? <Minus size={14} className="text-fg-faint" /> : <Plus size={14} className="text-fg-faint" />}
          {stageLabel}
        </button>
      )}
      {onViewHistory && (
        <button
          type="button"
          onClick={onViewHistory}
          className={MENU_ITEM_CLASS}
          data-testid="context-file-history"
        >
          <History size={14} className="text-fg-faint" />
          <Trans>View history</Trans>
        </button>
      )}
      {MENU_SEPARATOR}
      <button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(file.path);
          useToastStore.getState().addToast({ title: t`Path copied`, message: file.path, variant: 'info' });
          onClose();
        }}
        className={MENU_ITEM_CLASS}
        data-testid="context-copy-path"
      >
        <Copy size={14} className="text-fg-faint" />
        <Trans>Copy path</Trans>
      </button>
      <button
        type="button"
        disabled={!existsOnDisk}
        onClick={() => { window.electronAPI.shell.showItemInFolder(absolutePath); onClose(); }}
        className={MENU_ITEM_CLASS}
        data-testid="context-reveal-file"
      >
        <FolderOpen size={14} className="text-fg-faint" />
        {revealLabel()}
      </button>
      {canDiscard && (
        <>
          {MENU_SEPARATOR}
          <button
            type="button"
            disabled={stageDisabled}
            onClick={() => { staging?.requestDiscard(file.path, restoresTo); onClose(); }}
            className={DANGER_MENU_ITEM_CLASS}
            data-testid="context-discard"
          >
            <Undo2 size={14} />
            <Trans>Discard changes...</Trans>
          </button>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// File history popover
// ---------------------------------------------------------------------------

interface FileHistoryPopoverState {
  file: GitDiffFileEntry;
  x: number;
  y: number;
}

/** Per-file commit history popover, triggered from the file context menu's
 *  "View history" item. Fetches directly (mirrors CommitGraphPanel's own
 *  fetch, since this is a lazily-triggered, self-contained widget rather than
 *  part of the panel's main render-loop data flow). Selecting a row jumps the
 *  Changes panel to that file's diff at that commit. */
function FileHistoryPopover({
  state,
  worktreePath,
  projectPath,
  onSelectCommit,
  onClose,
}: {
  state: FileHistoryPopoverState;
  worktreePath?: string;
  projectPath?: string;
  onSelectCommit: (commit: GitFileHistoryCommit) => void;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const { file } = state;
  const historyFileName = file.path.split('/').pop() ?? file.path;
  // The history is stored with the key it was fetched for and `commits` is
  // derived from it, so a change of file or directory reads as "loading"
  // at once, with no effect having to clear the previous result first.
  const historyKey = JSON.stringify([worktreePath, projectPath, file.path]);
  const [fetchedHistory, setFetchedHistory] = useState<{ key: string; commits: GitFileHistoryCommit[] } | null>(null);
  const commits = fetchedHistory?.key === historyKey ? fetchedHistory.commits : null;

  useEffect(() => {
    let cancelled = false;
    window.electronAPI.git.fileHistory({ worktreePath, projectPath: projectPath ?? '', filePath: file.path })
      .then((result) => {
        if (!cancelled) setFetchedHistory({ key: historyKey, commits: result.commits });
      })
      .catch(() => {
        // report-ok: main's IPC wrap reports a handler's rejection, and the popover lists no commits.
        if (!cancelled) setFetchedHistory({ key: historyKey, commits: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [file.path, worktreePath, projectPath, historyKey]);

  useEffect(() => {
    const handleClick = (event: globalThis.MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) onClose();
    };
    // Same as the file context menu: Escape closes this popover, never the task window behind it.
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    document.addEventListener('mousedown', handleClick, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handleClick, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [onClose]);

  const popoverStyle: CSSProperties = {
    left: Math.min(state.x, window.innerWidth - 280),
    top: Math.min(state.y, window.innerHeight - 320),
  };

  return (
    <div
      ref={popoverRef}
      className="fixed z-50 bg-surface-raised border border-edge rounded-lg shadow-xl py-1 w-[280px] max-h-80 overflow-y-auto overlay-popover-in"
      style={{ ...popoverStyle, transformOrigin: 'top left' }}
      data-dismissable-layer
      data-testid="changes-file-history"
    >
      <Tooltip label={file.path}>
        <div className="px-3 py-1.5 text-[11px] font-medium text-fg-faint truncate border-b border-edge-subtle">
          <Trans>History: {historyFileName}</Trans>
        </div>
      </Tooltip>
      {commits === null ? (
        <div className="flex items-center justify-center py-4">
          <LoaderCircle size={14} className="animate-spin text-fg-faint" />
        </div>
      ) : commits.length === 0 ? (
        <div className="px-3 py-3 text-xs text-fg-disabled text-center"><Trans>No history found</Trans></div>
      ) : (
        commits.map((commit) => (
          <button
            key={commit.hash}
            type="button"
            onClick={() => onSelectCommit(commit)}
            className="w-full px-3 py-1.5 text-left hover:bg-surface-hover/40 transition-colors"
            data-testid="changes-file-history-row"
          >
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-fg-faint flex-shrink-0">{commit.shortHash}</span>
              <span className="truncate text-xs text-fg">{commit.subject}</span>
            </div>
            <div className="text-[11px] text-fg-faint truncate">
              {commit.authorName}
              {commit.authorTimestamp && ` · ${formatRelativeTime(commit.authorTimestamp)}`}
            </div>
          </button>
        ))
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Branch header
// ---------------------------------------------------------------------------

/**
 * Current branch and ahead/behind vs base: the same context the task-detail
 * embed's surface header shows, for the mounts that have none. No PR link and
 * no last commit, as in every host: the PR opens from the task window's menu,
 * the cards and the completed strip. The panel refreshes automatically
 * (working-tree + git-metadata watch), so there is no manual button.
 */
function BranchHeader({
  branchSummary,
  baseLabel,
  baseLabelCustom,
  baseLabelKind = 'branch',
  showsProjectFolder = false,
}: {
  branchSummary?: GitBranchSummaryResult | null;
  baseLabel?: string;
  baseLabelCustom?: boolean;
  baseLabelKind?: 'branch' | 'tag' | 'commit';
  showsProjectFolder?: boolean;
}) {
  const { t } = useLingui();
  const branch = branchSummary?.currentBranch;

  // Nothing known yet (or no branch context at all) - render nothing.
  if (!branchSummary) return null;

  return (
    <div className="border-b border-edge flex-shrink-0">
      <div className="flex items-center gap-1.5 px-3 py-2 text-xs">
        {showsProjectFolder && <ProjectFolderChip />}
        <GitBranch size={12} className="text-fg-muted flex-shrink-0" />
        <Tooltip label={branch ?? ''}>
          <span className="text-fg-secondary font-medium truncate" data-testid="changes-branch-name">
            {/* i18n-ok: git's own term for a checkout that is on no branch */}
            {branch ?? 'Detached HEAD'}
          </span>
        </Tooltip>
        {baseLabel && (
          <Tooltip label={baseLabelCustom ? t`Based on ${baseLabel}, not the project default` : t`Based on ${baseLabel}, the project default`}>
            <span
              className={`inline-flex shrink-0 items-center gap-0.5 rounded border px-1 py-px text-[11px] font-medium leading-none truncate ${
                baseLabelCustom ? 'border-accent/50 text-accent-fg' : 'border-edge-subtle text-fg-faint'
              }`}
              data-testid="changes-base-label"
              data-base-kind={baseLabelKind}
            >
              <BaseKindIcon kind={baseLabelKind} />
              {baseLabel}
            </span>
          </Tooltip>
        )}
        <AheadBehindCounts summary={branchSummary} className="flex items-center gap-1.5 text-fg-muted flex-shrink-0" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main panel
// ---------------------------------------------------------------------------

export function FileTreePanel({
  files,
  stagedFiles = null,
  selectedFile,
  selectedGroup = 'changes',
  onSelect,
  pickedFiles = null,
  onPickFiles,
  staging = null,
  totalInsertions,
  totalDeletions,
  branchSummary,
  showBranchHeader = true,
  showsProjectFolder = false,
  viewedFiles,
  onToggleViewed,
  scope,
  onScopeChange,
  baseLabel,
  baseLabelCustom,
  baseLabelKind,
  selection,
  loaded = true,
  worktreePath,
  projectPath,
  onSelectHistoryCommit,
  onOpenInNewWindow,
}: FileTreePanelProps) {
  const { t } = useLingui();
  const [searchQuery, setSearchQuery] = useState('');
  const [contextMenu, setContextMenu] = useState<FileContextMenuState | null>(null);
  const [historyPopover, setHistoryPopover] = useState<FileHistoryPopoverState | null>(null);

  const sort = useConfigStore((state) => state.config.diffFileSort);
  const sortTip = translateText(SORT_TIPS[sort] ?? SORT_TIPS.name);
  // Every changed file once, a file in both Working groups included.
  const allFiles = useMemo(() => {
    if (!stagedFiles) return files;
    const seen = new Set(files.map((file) => file.path));
    return [...files, ...stagedFiles.filter((file) => !seen.has(file.path))];
  }, [files, stagedFiles]);
  const fileCount = allFiles.length;
  const flat = useConfigStore((state) => state.config.diffFlatList);
  const updateConfig = useConfigStore((state) => state.updateConfig);

  // Sort mode menu (replaces the old blind 3-cycle button: a 4-mode cycle with
  // no visible state was unlearnable). Portal + fixed per
  // .claude/rules/popover-escapes-clipping.md - the rail is an overflow-hidden
  // column, so an in-flow menu would clip.
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortButtonRef = useRef<HTMLDivElement>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const { style: sortMenuStyle, placement: sortMenuPlacement } = usePopoverPosition(
    sortButtonRef,
    sortMenuRef,
    sortMenuOpen,
    { mode: 'dropdown', strategy: 'fixed', preferRight: false },
  );
  useEffect(() => {
    if (!sortMenuOpen) return;
    // The menu is portaled OUT of the trigger's subtree, so a click inside it
    // must also count as "inside" (capture phase to beat scroll containers).
    const handleClickOutside = (event: PointerEvent) => {
      if (
        sortButtonRef.current && !sortButtonRef.current.contains(event.target as Node) &&
        (!sortMenuRef.current || !sortMenuRef.current.contains(event.target as Node))
      ) {
        setSortMenuOpen(false);
      }
    };
    // Escape closes the MENU, not the window behind it. The host dialog /
    // pop-out dismisses itself on a bubble-phase document Escape, so without
    // this capture-phase intercept the first Escape over an open menu also
    // closes the user's whole task window. Same guard KebabMenu carries.
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setSortMenuOpen(false);
    };
    document.addEventListener('pointerdown', handleClickOutside, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('pointerdown', handleClickOutside, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [sortMenuOpen]);

  // Collapse-all / expand-all command for the tree. `expand` is the last-applied
  // direction (drives the button icon); bumping `nonce` re-applies it.
  const [expansion, setExpansion] = useState({ expand: true, nonce: 0 });
  const toggleCollapseAll = useCallback(() => {
    setExpansion((previous) => ({ expand: !previous.expand, nonce: previous.nonce + 1 }));
  }, []);

  const viewedCount = useMemo(
    () => allFiles.reduce((count, file) => (viewedFiles.has(file.path) ? count + 1 : count), 0),
    [allFiles, viewedFiles],
  );

  // The lists the tree draws: Staged Changes above Changes in the Working
  // view, else the one diff. The filter applies to every list.
  const sections = useMemo<FileSection[]>(() => {
    const query = searchQuery.toLowerCase();
    const filter = (list: GitDiffFileEntry[]) => (query ? list.filter((file) => file.path.toLowerCase().includes(query)) : list);
    if (!stagedFiles) return [{ group: null, files: filter(files) }];
    return [{ group: 'staged', files: filter(stagedFiles) }, { group: 'changes', files: filter(files) }];
  }, [files, stagedFiles, searchQuery]);

  // A plain click opens a file. Ctrl/Cmd-click picks or drops a row and
  // Shift-click picks a run of rows, within one Working group, for a stage or
  // unstage of several files. Outside the Working view every click is plain.
  const pickAnchorRef = useRef<{ group: ChangesFileGroup; path: string } | null>(null);
  // Read at click time, so a new pick or selection does not hand every row a new handler.
  const clickStateRef = useRef({ pickedFiles, selectedFile, selectedGroup });
  useLayoutEffect(() => {
    clickStateRef.current = { pickedFiles, selectedFile, selectedGroup };
  });
  const handleRowClick = useCallback((row: FlatFileRow, event: ReactMouseEvent, orderedRows: FlatFileRow[]) => {
    const { pickedFiles, selectedFile, selectedGroup } = clickStateRef.current;
    const group = row.group;
    const toggle = event.ctrlKey || event.metaKey;
    if (!group || !onPickFiles || (!toggle && !event.shiftKey)) {
      pickAnchorRef.current = group ? { group, path: row.file.path } : null;
      onPickFiles?.(null);
      onSelect(row.file.path, group ?? undefined);
      return;
    }
    // What is picked now in this group: the picked rows, or the open file.
    const current = pickedFiles?.group === group
      ? pickedFiles.paths
      : selectedFile && selectedGroup === group ? [selectedFile] : [];
    if (toggle) {
      const next = current.includes(row.file.path)
        ? current.filter((path) => path !== row.file.path)
        : [...current, row.file.path];
      pickAnchorRef.current = { group, path: row.file.path };
      onPickFiles(next.length > 0 ? { group, paths: next } : null);
      return;
    }
    const groupRows = orderedRows.filter((candidate) => candidate.group === group);
    const anchorPath = pickAnchorRef.current?.group === group
      ? pickAnchorRef.current.path
      : selectedGroup === group ? selectedFile : null;
    const anchorIndex = anchorPath ? groupRows.findIndex((candidate) => candidate.file.path === anchorPath) : -1;
    const targetIndex = groupRows.findIndex((candidate) => candidate.file.path === row.file.path);
    const from = anchorIndex === -1 ? targetIndex : Math.min(anchorIndex, targetIndex);
    const to = anchorIndex === -1 ? targetIndex : Math.max(anchorIndex, targetIndex);
    onPickFiles({ group, paths: groupRows.slice(from, to + 1).map((candidate) => candidate.file.path) });
  }, [onPickFiles, onSelect]);

  const handleFileContextMenu = useCallback((row: FlatFileRow, event: ReactMouseEvent) => {
    event.preventDefault();
    setContextMenu({ file: row.file, group: row.group, x: event.clientX, y: event.clientY });
  }, []);

  // Stage or Unstage acts on the picked rows when the clicked row is one of them.
  const contextStageTargets = useMemo<readonly string[]>(() => {
    if (!contextMenu) return [];
    const clicked = contextMenu.file.path;
    if (pickedFiles && pickedFiles.group === contextMenu.group && pickedFiles.paths.includes(clicked)) return pickedFiles.paths;
    return [clicked];
  }, [contextMenu, pickedFiles]);
  const contextHasStagedEdits = contextMenu !== null && (stagedFiles ?? []).some((file) => file.path === contextMenu.file.path);

  const handleViewHistory = useCallback(() => {
    if (!contextMenu) return;
    setHistoryPopover({ file: contextMenu.file, x: contextMenu.x, y: contextMenu.y });
    setContextMenu(null);
  }, [contextMenu]);

  return (
    <div className="flex flex-col h-full" data-testid="changes-file-tree">
      {/* Branch context + refresh. Suppressed in the task-detail embed, where the
          shared surface header owns this context (see showBranchHeader). */}
      {showBranchHeader && (
        <BranchHeader branchSummary={branchSummary} baseLabel={baseLabel} baseLabelCustom={baseLabelCustom} baseLabelKind={baseLabelKind} showsProjectFolder={showsProjectFolder} />
      )}

      {/* Diff scope: working changes (with its Staged Changes and Changes
          groups) or the full branch. A segmented control rather than a
          dropdown. Below a 200px rail (it gives ground down to 160px, see
          RAIL_DEFAULT_WIDTH_CLAMP in ChangesPanel.tsx) the padding and type
          step down, a margin sized when it held three options. flex-1 hands any spare width back as
          padding, so the tight padding only shows when space is short. The query
          container wraps this row alone: the row and history menus below are
          `position: fixed` at the cursor, and nothing that can become their
          containing block may sit above them. */}
      {selection ? (
        <div className="@container/file-tree flex-shrink-0">
          <div className="px-1 @[200px]/file-tree:px-2 py-1.5 border-b border-edge">{selection}</div>
        </div>
      ) : scope && onScopeChange && (
        <div className="@container/file-tree flex-shrink-0">
          <div className="px-1 @[200px]/file-tree:px-2 py-1.5 border-b border-edge">
            <div
              role="radiogroup"
              aria-label={t`Diff scope`}
              data-testid="changes-scope-select"
              className="flex gap-0.5 rounded border border-edge-input bg-surface-hover p-0.5"
            >
              {SCOPE_OPTIONS.map((option) => {
                const active = scope === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => onScopeChange(option.value)}
                    data-testid={`changes-scope-${option.value}`}
                    className={`flex-1 whitespace-nowrap rounded px-0.5 py-1 text-[11px] transition-colors @[200px]/file-tree:px-2 @[200px]/file-tree:text-xs ${
                      active
                        ? 'bg-accent-emphasis text-accent-on font-medium'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/60'
                    }`}
                  >
                    {translateText(option.label)}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* List header: file count + view controls (sort, tree/flat, collapse-all),
          right-aligned. The filter search gets its own full-width row below. A
          2px review-progress fill rides the header's bottom edge, growing with
          the viewed count (its width transition is the live feedback; a restore
          paints once at the final width, so nothing replays). */}
      {/* Small-layout discipline: this row must hold ONE line at the rail's
          160px floor - every text span is nowrap, the counts are compact
          numerals with the full sentences in tooltips, and the row clips
          (overflow-hidden) rather than wraps if extreme numbers exceed it.
          Rhythm: the +/- diffstat is a tight PAIR (gap-1, like the file rows)
          set off from the file count by the row gap, so the cluster reads as
          "count, then stats" instead of one condensed token string. */}
      <div
        className="relative flex items-center gap-2 overflow-hidden px-2 py-1.5 border-b border-edge text-xs text-fg-muted flex-shrink-0"
        data-testid="changes-list-header"
      >
        <span className="whitespace-nowrap"><Plural value={fileCount} one="# file" other="# files" /></span>
        {(totalInsertions > 0 || totalDeletions > 0) && (
          <span className="flex items-center gap-1 whitespace-nowrap tabular-nums">
            {totalInsertions > 0 && <span className="text-green-400">+{totalInsertions}</span>}
            {totalDeletions > 0 && <span className="text-red-400">-{totalDeletions}</span>}
          </span>
        )}
        {/* Full-width bar scaled from its left edge, rather than a width
            transition: Chromium composites only transform and opacity, so a
            width animation stops producing frames for exactly as long as the
            renderer's main thread is blocked - which, beside a live agent, is
            often. Same reasoning as the activity marks. */}
        {viewedCount > 0 && (
          <span
            aria-hidden
            data-testid="changes-viewed-progress"
            className="absolute left-0 bottom-0 h-[2px] w-full origin-left bg-accent/60 transition-transform duration-300 motion-reduce:transition-none [.no-motion_&]:transition-none"
            style={{ transform: `scaleX(${viewedCount / Math.max(fileCount, 1)})` }}
          />
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {fileCount > 0 && (
            // Always visible once there are files (0/n included), so the
            // review-marks feature is discoverable before the first mark.
            // Bare n/m - the word lives in the tooltip; the rail cannot
            // afford it at 220px (matches the surface header's chip).
            <Tooltip label={t`${viewedCount} of ${plural(fileCount, { one: '# file viewed', other: '# files viewed' })}`}>
              <span
                className="flex items-center gap-1 whitespace-nowrap text-fg-faint tabular-nums"
                data-testid="changes-viewed-count"
              >
                <Check
                  size={11}
                  className={
                    viewedCount === 0
                      ? 'text-fg-disabled' // nothing reviewed yet: the chip is a label, not a signal
                      : viewedCount === fileCount
                        ? 'text-green-400'
                        : 'text-accent'
                  }
                />
                {viewedCount}/{fileCount}
              </span>
            </Tooltip>
          )}
          <div className="flex items-center gap-0.5">
            {/* The name says the current view; the detail says what a click does. */}
            <Tooltip label={flat ? t`Flat list` : t`Tree view`} detail={flat ? t`Switch to tree` : t`Switch to flat list`}>
              <button
                type="button"
                onClick={() => updateConfig({ diffFlatList: !flat })}
                aria-label={flat ? t`Flat list` : t`Tree view`}
                data-testid="changes-tree-flat"
                data-flat={flat}
                className="flex-shrink-0 p-1 rounded text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors"
              >
                {flat ? <List size={14} /> : <ListTree size={14} />}
              </button>
            </Tooltip>
            {/* Always rendered (disabled in flat mode, where there are no
                directories) so toggling tree/flat never shifts the other buttons. */}
            <Tooltip label={tipLabel({ disabled: flat, disabledReason: t`Tree view only`, tip: expansion.expand ? t`Collapse all` : t`Expand all` })}>
              <button
                type="button"
                onClick={toggleCollapseAll}
                disabled={flat}
                aria-label={expansion.expand ? t`Collapse all` : t`Expand all`}
                data-testid="changes-collapse-all"
                className="flex-shrink-0 p-1 rounded text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors disabled:opacity-30 disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-fg-muted"
              >
                {expansion.expand ? <ArrowsToAxisDashedHorizontal size={14} /> : <ArrowsFromAxisDashedHorizontal size={14} />}
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      {/* Filter + sort: querying / ordering the list, grouped in one control. */}
      <div className="px-2 py-1.5 border-b border-edge flex-shrink-0">
        <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-surface text-xs">
          <Search size={12} className="text-fg-muted flex-shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t`Filter files...`}
            className="bg-transparent outline-none flex-1 min-w-0 text-fg placeholder:text-fg-disabled"
          />
          <div ref={sortButtonRef} className="flex-shrink-0 -mr-1">
            <Tooltip
              label={sortTip}
              enabled={!sortMenuOpen}
            >
              <button
                type="button"
                onClick={() => setSortMenuOpen((open) => !open)}
                aria-label={sortTip}
                aria-expanded={sortMenuOpen}
                data-testid="changes-sort"
                className={`p-1 rounded transition-colors ${sortMenuOpen ? 'bg-surface-hover text-fg' : 'text-fg-muted hover:text-fg hover:bg-surface-hover'}`}
              >
                <ArrowDownUp size={14} />
              </button>
            </Tooltip>
            <OverlayPopover
              open={sortMenuOpen}
              popoverRef={sortMenuRef}
              style={sortMenuStyle}
              portal
              transformOrigin={sortMenuPlacement.vertical === 'above' ? 'bottom center' : 'top center'}
              className="fixed z-[2147483646] min-w-[160px] rounded-md border border-edge bg-surface-raised py-1 shadow-lg"
              role="menu"
              data-testid="changes-sort-menu"
            >
              {SORT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={sort === option.value}
                  onClick={() => {
                    updateConfig({ diffFileSort: option.value });
                    setSortMenuOpen(false);
                  }}
                  data-testid={`changes-sort-option-${option.value}`}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-secondary hover:bg-surface-hover hover:text-fg transition-colors"
                >
                  <span className="flex w-3.5 items-center justify-center">
                    {sort === option.value && <Check size={12} className="text-accent" />}
                  </span>
                  {translateText(option.label)}
                </button>
              ))}
            </OverlayPopover>
          </div>
        </div>
      </div>

      {/* File tree */}
      {!loaded && allFiles.length === 0 ? (
        // Initial fetch in flight: pulse rows, never a premature "No changes
        // found" (the false negative this branch exists to prevent).
        <div className="flex-1 p-2 space-y-1.5" data-testid="changes-file-tree-skeleton">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={index} className="h-4 rounded bg-surface-hover animate-pulse" style={{ opacity: 1 - index * 0.15 }} />
          ))}
        </div>
      ) : sections.every((section) => section.files.length === 0) ? (
        allFiles.length === 0 ? (
          // An empty diff is ONE fact, so it gets ONE sentence. The list
          // header above already reads "0 files", and the diff pane carries
          // the surface's "No changes to review"; a third statement here just
          // printed the same nothing twice, side by side. The spacer keeps the
          // rail's shape so History stays pinned to the bottom.
          <div className="flex-1" />
        ) : (
          // The filter matching nothing IS the rail's own fact - the file set
          // is not empty, this view of it is - so the rail states that itself.
          <div className="flex-1 flex flex-col items-center justify-center gap-2 p-4 text-center">
            <Search size={22} className="text-fg-disabled" />
            <span className="text-sm text-fg-muted"><Trans>No matching files</Trans></span>
          </div>
        )
      ) : (
        <VirtualizedFileTree
          sections={sections}
          selectedFile={selectedFile}
          selectedGroup={selectedGroup}
          pickedFiles={pickedFiles}
          viewedFiles={viewedFiles}
          sort={sort}
          flat={flat}
          expansionCommand={expansion}
          onRowClick={handleRowClick}
          onToggleViewed={onToggleViewed}
          onContextMenu={handleFileContextMenu}
          onOpenInNewWindow={onOpenInNewWindow}
          defaultExpanded
          staging={stagedFiles ? staging : null}
        />
      )}

      {contextMenu && (
        <FileContextMenu
          state={contextMenu}
          worktreePath={worktreePath}
          projectPath={projectPath}
          staging={stagedFiles ? staging : null}
          stageTargets={contextStageTargets}
          hasStagedEdits={contextHasStagedEdits}
          onOpenInNewWindow={onOpenInNewWindow ? () => { onOpenInNewWindow(contextMenu.file.path); setContextMenu(null); } : undefined}
          onViewHistory={onSelectHistoryCommit ? handleViewHistory : undefined}
          onClose={() => setContextMenu(null)}
        />
      )}

      {historyPopover && onSelectHistoryCommit && (
        <FileHistoryPopover
          state={historyPopover}
          worktreePath={worktreePath}
          projectPath={projectPath}
          onSelectCommit={(commit) => {
            onSelectHistoryCommit(historyPopover.file.path, commit);
            setHistoryPopover(null);
          }}
          onClose={() => setHistoryPopover(null)}
        />
      )}
    </div>
  );
}
