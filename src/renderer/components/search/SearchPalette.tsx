import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search, X, LoaderCircle, Archive, MessageSquare, Terminal, History, Sparkles, Brain, CornerDownLeft } from 'lucide-react';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useBoardStore } from '../../stores/board-store';
import { useBacklogStore } from '../../stores/backlog-store';
import { useKnowledgeGraphStore } from '../../stores/knowledge-graph-store';
import { useToastStore } from '../../stores/toast-store';
import { useUpdaterStore } from '../../stores/updater-store';
import { formatRelativeTime } from '../../lib/datetime';
import { useOverlayPhase } from '../../hooks/useOverlayPhase';
import { useRegisterOpenOverlay } from '../../utils/overlay-gate';
import { usePopOut } from '../../pop-out/usePopOut';
import { Tooltip } from '../Tooltip';
import type { SearchHit, SearchHitKind } from '../../../shared/types';
import { asSentence, rejectionMessage } from '../../lib/ipc-error';

const SEARCH_DEBOUNCE_MS = 200;

// Stable empty list so the grouping memo keeps a referentially constant input
// while there is nothing to show.
// hmr-safe: never mutated; a referential-identity sentinel for "no hits".
const EMPTY_HITS: SearchHit[] = [];

type Scope = 'current' | 'all';

interface SearchPaletteProps {
  onClose: () => void;
}

/** Render order - projects float above tasks for fast nav. Each label is
 *  shown exactly once even if there are zero hits in that group. */
const KIND_ORDER: SearchHitKind[] = ['project', 'task', 'backlog', 'conversation', 'session_event'];

const KIND_LABEL: Record<SearchHitKind, MessageDescriptor> = {
  project: msg`Projects`,
  task: msg`Tasks`,
  backlog: msg`Backlog`,
  conversation: msg`Conversations`,
  session_event: msg`Session events`,
};

export function SearchPalette({ onClose }: SearchPaletteProps) {
  const { t } = useLingui();
  const { requestClose, backdropClassName, contentClassName, onAnimationEnd } = useOverlayPhase(
    onClose,
    { variant: 'command-bar', skipEnterOnHmr: true },
  );
  // While the palette is open no toast takes a click (ToastContainer).
  useRegisterOpenOverlay();
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [scope, setScope] = useState<Scope>('current');
  // Keyword only, and instant: Quick Find matches the words in tasks, ticket
  // numbers, backlog, and conversations. Meaning-based search lives in the
  // Knowledge Graph, which the last row hands a query to. Opening Quick Find
  // starts no embedding model.
  const knowledgeGraphPopOut = usePopOut('knowledge-graph', {});
  // The last search that settled, stamped with the key it ran for. `results`
  // and `isSearching` derive from it against the current key, so a new query
  // reads as searching at once and a cleared one as empty, with no effect
  // having to set a flag or clear a list (the cascading-render shape React's
  // compiler rules forbid). The previous hits stay on screen while the next
  // search runs, as they did when the flag was state.
  const [search, setSearch] = useState<{ key: string; hits: SearchHit[] } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const backdropMouseDown = useRef(false);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeq = useRef(0);

  const currentProjectId = useProjectStore((state) => state.currentProject?.id ?? null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (debounceTimer.current !== null) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      setDebouncedQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
    };
  }, [query]);

  // A search runs for a non-empty (debounced) query with a project to search from.
  const debouncedTrimmed = debouncedQuery.trim();
  const searchKey = debouncedTrimmed && currentProjectId
    ? JSON.stringify([debouncedTrimmed, scope, currentProjectId])
    : null;
  const results: SearchHit[] = searchKey === null ? EMPTY_HITS : (search?.hits ?? EMPTY_HITS);
  const isSearching = searchKey !== null && search?.key !== searchKey;

  useEffect(() => {
    if (searchKey === null || !currentProjectId) return;
    const seq = ++requestSeq.current;
    window.electronAPI.search
      .everything({ query: debouncedTrimmed, scope, currentProjectId, mode: 'keyword' })
      .then((hits) => {
        if (seq !== requestSeq.current) return;
        setSearch({ key: searchKey, hits });
        setSelectedIndex(0);
      })
      .catch((error) => {
        // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
        if (seq !== requestSeq.current) return;
        const message = rejectionMessage(error);
        useToastStore.getState().addToast({ title: t`Search failed`, message: asSentence(message), variant: 'error' });
        setSearch({ key: searchKey, hits: [] });
      });
  }, [searchKey, debouncedTrimmed, scope, currentProjectId, t]);

  const grouped = useMemo(() => {
    const buckets: Partial<Record<SearchHitKind, SearchHit[]>> = {};
    for (const hit of results) {
      (buckets[hit.kind] ??= []).push(hit);
    }
    const flat: SearchHit[] = [];
    const headings: GroupHeading[] = [];
    for (const kind of KIND_ORDER) {
      const bucket = buckets[kind];
      if (!bucket || bucket.length === 0) continue;
      headings.push({ index: flat.length, kind, count: bucket.length });
      flat.push(...bucket);
    }
    return { flat, headings };
  }, [results]);

  const activate = useCallback(async (hit: SearchHit) => {
    const sessionStore = useSessionStore.getState();
    const projectStore = useProjectStore.getState();
    const boardStore = useBoardStore.getState();
    const isCrossProject = hit.projectId !== projectStore.currentProject?.id;

    const switchProjectIfNeeded = async (): Promise<boolean> => {
      if (!isCrossProject) return true;
      // openProject has already reported any failure itself (a toast, or the
      // missing-path dialog); nothing further to raise here.
      const outcome = await projectStore.openProject(hit.projectId);
      return outcome === 'opened';
    };

    switch (hit.kind) {
      case 'project': {
        if (hit.projectId !== projectStore.currentProject?.id) {
          await switchProjectIfNeeded();
        }
        break;
      }
      case 'task': {
        sessionStore.setPendingOpenTaskId(null);
        if (isCrossProject) {
          sessionStore.setPendingOpenTaskId(hit.taskId);
          if (!(await switchProjectIfNeeded())) {
            sessionStore.setPendingOpenTaskId(null);
            return;
          }
        } else {
          sessionStore.setDetailTaskId(hit.taskId);
        }
        break;
      }
      case 'session_event': {
        sessionStore.setScrollToEventKey(hit.eventKey);
        if (isCrossProject) {
          sessionStore.setPendingOpenTaskId(hit.taskId);
          if (!(await switchProjectIfNeeded())) {
            sessionStore.setPendingOpenTaskId(null);
            sessionStore.setScrollToEventKey(null);
            return;
          }
        } else {
          sessionStore.setDetailTaskId(hit.taskId);
        }
        break;
      }
      case 'conversation': {
        // A live agent still owns this session: open the task so the user lands
        // in the active terminal, not the read-only history. Needs a task row.
        if (hit.sessionActive && hit.taskId !== null) {
          if (isCrossProject) {
            sessionStore.setPendingOpenTaskId(hit.taskId);
            if (!(await switchProjectIfNeeded())) {
              sessionStore.setPendingOpenTaskId(null);
              return;
            }
          } else {
            sessionStore.setDetailTaskId(hit.taskId);
          }
          break;
        }
        // Otherwise open the read-only conversation viewer. Scroll-to-turn is a
        // one-shot consumed by the viewer; set it before the (possibly async)
        // project switch so it is armed when the window mounts.
        if (isCrossProject) {
          // The project switch resets `scrollToTurnUuid`, so hand it off via a
          // pending signal alongside the session id (mirrors _pendingOpenConversation);
          // `useProjectSwitchEffect` re-arms both once the destination loads.
          sessionStore.setPendingOpenConversation(hit.sessionId);
          sessionStore.setPendingScrollToTurnUuid(hit.turnUuid);
          if (!(await switchProjectIfNeeded())) {
            sessionStore.setPendingOpenConversation(null);
            sessionStore.setPendingScrollToTurnUuid(null);
            return;
          }
        } else {
          sessionStore.setScrollToTurnUuid(hit.turnUuid);
          sessionStore.setConversationSessionId(hit.sessionId);
        }
        break;
      }
      case 'backlog': {
        if (isCrossProject && !(await switchProjectIfNeeded())) return;
        boardStore.setActiveView('backlog');
        useBacklogStore.getState().setScrollToBacklogId(hit.backlogId);
        break;
      }
    }
    // What was picked is on the board, under the Updates page.
    useUpdaterStore.getState().closePage();
    requestClose();
  }, [requestClose]);

  const trimmedQuery = query.trim();
  const hasQuery = trimmedQuery.length > 0;
  // The Ask row follows the last hit. A question usually matches no keywords,
  // so with no hits it is row 0, which is where selection lands when a search
  // settles: Enter then asks it.
  const askRowIndex = hasQuery ? grouped.flat.length : -1;
  const rowCount = grouped.flat.length + (hasQuery ? 1 : 0);

  /** Hand what was typed to the Knowledge Graph, which asks it. */
  const askKnowledgeGraph = useCallback(() => {
    if (!trimmedQuery) return;
    if (knowledgeGraphPopOut.isOpen) {
      // The detached graph is its own window with its own store, so the
      // question cannot be handed across; bring that window forward instead.
      knowledgeGraphPopOut.focus();
    } else {
      useKnowledgeGraphStore.getState().askInGraph(trimmedQuery, currentProjectId);
    }
    requestClose();
  }, [trimmedQuery, knowledgeGraphPopOut, currentProjectId, requestClose]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      // Stop the native event from reaching document-level Escape listeners
      // (BaseDialog, TaskDetailWindow) below this overlay - otherwise a task
      // detail open underneath Quick Find closes on the same keypress instead
      // of only Quick Find. A second Escape then closes the dialog normally.
      event.stopPropagation();
      requestClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIndex((currentIndex) => (rowCount === 0 ? 0 : Math.min(currentIndex + 1, rowCount - 1)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIndex((currentIndex) => Math.max(currentIndex - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (selectedIndex === askRowIndex) {
        askKnowledgeGraph();
        return;
      }
      const hit = grouped.flat[selectedIndex];
      if (hit) activate(hit);
    }
  }, [grouped.flat, selectedIndex, activate, requestClose, rowCount, askRowIndex, askKnowledgeGraph]);

  // Scroll selected row into view
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>(`[data-row-index="${selectedIndex}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, results]);

  const showEmpty = !hasQuery;
  // A search is pending while the debounce is still catching up to the live query
  // (query !== debouncedQuery) or while the IPC search is in flight. Show
  // "Searching..." during that window rather than a premature "No matches".
  const searching = isSearching || (hasQuery && trimmedQuery !== debouncedQuery.trim());
  const hasResults = grouped.flat.length > 0;

  return (
    <div
      className={`fixed inset-0 bg-black/60 z-50 ${backdropClassName}`}
      onMouseDown={(event) => { backdropMouseDown.current = event.target === event.currentTarget; }}
      onMouseUp={(event) => {
        if (event.target === event.currentTarget && backdropMouseDown.current) requestClose();
        backdropMouseDown.current = false;
      }}
      onKeyDown={handleKeyDown}
      data-testid="search-palette"
    >
      <div
        className={`absolute top-20 left-1/2 -translate-x-1/2 w-[70%] max-w-3xl ${contentClassName}`}
        onAnimationEnd={onAnimationEnd}
        onMouseDown={(event) => event.stopPropagation()}
        data-testid="search-palette-card"
      >
        <div className="bg-surface-raised border border-edge rounded-lg shadow-2xl overflow-hidden flex flex-col">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-edge">
            <Search size={16} className="flex-shrink-0 text-fg-disabled" />
            <input
              ref={inputRef}
              data-testid="search-palette-input"
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t`Search tasks, backlog, conversations, session events, projects...`}
              className="flex-1 min-w-0 bg-transparent text-sm text-fg placeholder-fg-muted outline-none"
            />
            {/* Corner spinner only while results are already on screen (a
                re-query); the empty "Searching..." state carries its own inline
                spinner, so the two never show at once. */}
            {searching && hasResults ? (
              <LoaderCircle size={14} className="text-fg-muted animate-spin flex-shrink-0" />
            ) : null}
            <ScopeToggle scope={scope} onChange={setScope} />
            <button
              type="button"
              onClick={requestClose}
              className="p-1 text-fg-muted hover:text-fg transition-colors rounded hover:bg-surface-hover/60"
              aria-label={t`Close search`}
              data-testid="search-palette-close"
            >
              <X size={14} />
            </button>
          </div>

          <div ref={listRef} className="max-h-[60vh] overflow-y-auto">
            {showEmpty ? (
              <EmptyState />
            ) : hasResults ? (
              <ul className="py-1" data-testid="search-palette-results">
                {grouped.headings.map((heading) => (
                  <RenderGroup
                    key={heading.kind}
                    heading={heading}
                    flat={grouped.flat}
                    selectedIndex={selectedIndex}
                    onHover={setSelectedIndex}
                    onActivate={activate}
                  />
                ))}
              </ul>
            ) : searching ? (
              <div
                className="flex items-center justify-center gap-2 px-4 py-6 text-sm text-fg-muted"
                data-testid="search-searching"
              >
                <LoaderCircle size={14} className="animate-spin flex-shrink-0" />
                <Trans>Searching...</Trans>
              </div>
            ) : (
              <div className="px-4 py-6 text-sm text-fg-muted text-center" data-testid="search-no-matches">
                {scope === 'all'
                  ? <Trans>No keyword matches in any project.</Trans>
                  : <Trans>No keyword matches in this project.</Trans>}
              </div>
            )}
            {hasQuery ? (
              <AskRow
                question={trimmedQuery}
                rowIndex={askRowIndex}
                isSelected={selectedIndex === askRowIndex}
                onHover={() => setSelectedIndex(askRowIndex)}
                onClick={askKnowledgeGraph}
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

interface AskRowProps {
  question: string;
  rowIndex: number;
  isSelected: boolean;
  onHover: () => void;
  onClick: () => void;
}

/**
 * The last row: hand what was typed to the Knowledge Graph, which answers by
 * meaning. Quick Find itself matches words only, so a question lands here.
 */
function AskRow({ question, rowIndex, isSelected, onHover, onClick }: AskRowProps) {
  return (
    <button
      type="button"
      data-row-index={rowIndex}
      data-testid="search-palette-ask"
      aria-selected={isSelected}
      onMouseEnter={onHover}
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 border-t border-edge px-3 py-2.5 text-left transition-colors ${
        isSelected ? 'bg-surface-hover' : 'hover:bg-surface-hover/60'
      }`}
    >
      <Brain size={16} className="flex-shrink-0 text-accent" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-sm text-fg">
        <Trans>Ask the Knowledge Graph: <span className="text-fg-secondary">&quot;{question}&quot;</span></Trans>
      </span>
      {isSelected ? (
        <span className="flex flex-shrink-0 items-center gap-1 text-xs text-fg-muted">
          <CornerDownLeft size={12} aria-hidden="true" />
          {/* i18n-ok: names the Enter key beside its glyph, as a key cap does */}
          Enter
        </span>
      ) : null}
    </button>
  );
}

interface GroupHeading {
  index: number;
  kind: SearchHitKind;
  count: number;
}

interface RenderGroupProps {
  heading: GroupHeading;
  flat: SearchHit[];
  selectedIndex: number;
  onHover: (index: number) => void;
  onActivate: (hit: SearchHit) => void;
}

function RenderGroup({ heading, flat, selectedIndex, onHover, onActivate }: RenderGroupProps) {
  // Render rows belonging to this group: indices [heading.index, heading.index + heading.count)
  const rows: { hit: SearchHit; flatIndex: number }[] = [];
  for (let offset = 0; offset < heading.count; offset++) {
    const flatIndex = heading.index + offset;
    rows.push({ hit: flat[flatIndex], flatIndex });
  }
  return (
    <>
      <li className="px-3 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-fg-disabled">
        {i18n._(KIND_LABEL[heading.kind])}
        <span className="ml-2 text-fg-disabled normal-case font-normal">{heading.count}</span>
      </li>
      {rows.map(({ hit, flatIndex }) => (
        <ResultRow
          key={`${hit.kind}-${flatIndex}`}
          hit={hit}
          rowIndex={flatIndex}
          isSelected={flatIndex === selectedIndex}
          onHover={() => onHover(flatIndex)}
          onClick={() => onActivate(hit)}
        />
      ))}
    </>
  );
}

interface ScopeToggleProps {
  scope: Scope;
  onChange: (scope: Scope) => void;
}

function ScopeToggle({ scope, onChange }: ScopeToggleProps) {
  const { t } = useLingui();
  return (
    <div className="flex items-center gap-0.5 rounded-md bg-surface-hover/50 p-0.5 flex-shrink-0">
      <ScopeButton label={t`This project`} active={scope === 'current'} onClick={() => onChange('current')} />
      <ScopeButton label={t`All projects`} active={scope === 'all'} onClick={() => onChange('all')} />
    </div>
  );
}

function ScopeButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'px-2 py-0.5 text-xs rounded transition-colors ' +
        (active ? 'bg-surface-raised text-fg shadow-sm' : 'text-fg-muted hover:text-fg')
      }
    >
      {label}
    </button>
  );
}

function EmptyState() {
  return (
    <div className="px-4 py-8 text-sm text-fg-muted text-center space-y-1">
      <div><Trans>Search across tasks, backlog, conversations, session events, and projects.</Trans></div>
      <div className="text-xs text-fg-disabled">
        <Trans>Type to find by title, description, or tool call.</Trans>
      </div>
    </div>
  );
}

interface ResultRowProps {
  hit: SearchHit;
  rowIndex: number;
  isSelected: boolean;
  onHover: () => void;
  onClick: () => void;
}

function ResultRow({ hit, rowIndex, isSelected, onHover, onClick }: ResultRowProps) {
  // A hit with no match range (matchStart === matchEnd) is a semantic / no-offset
  // hit: render the snippet plain, with no <mark> highlight.
  const hasMatchRange = hit.matchEnd > hit.matchStart;
  const before = hit.snippet.slice(0, hit.matchStart);
  const matched = hit.snippet.slice(hit.matchStart, hit.matchEnd);
  const after = hit.snippet.slice(hit.matchEnd);
  return (
    <li>
      <button
        type="button"
        data-row-index={rowIndex}
        data-testid="search-palette-result"
        data-result-kind={hit.kind}
        onClick={onClick}
        onMouseEnter={onHover}
        className={
          'w-full text-left px-3 py-2 flex flex-col gap-1 transition-colors ' +
          (isSelected ? 'bg-surface-hover' : 'hover:bg-surface-hover/60')
        }
      >
        <ResultRowHeader hit={hit} />
        <div className="text-xs text-fg-muted truncate">
          {hasMatchRange ? (
            <>
              <span>{before}</span>
              <mark className="bg-amber-400/30 text-fg rounded px-0.5">{matched}</mark>
              <span>{after}</span>
            </>
          ) : (
            <span>{hit.snippet}</span>
          )}
        </div>
      </button>
    </li>
  );
}

/**
 * Map a conversation chunk's dominant role to a short row badge, or null for
 * the agent speaking ('assistant' and 'mixed'), which the snippet's
 * "Assistant:" prefix already says, so only the non-obvious roles (You / Tool /
 * System) get one. Decided on the role, never on the translated word.
 */
function turnKindBadge(turnKind: string): string | null {
  switch (turnKind) {
    case 'user':
      return i18n._(msg`You`);
    case 'tool_result':
      return i18n._(msg`Tool`);
    case 'system':
      return i18n._(msg`System`);
    default:
      return null;
  }
}

function ResultRowHeader({ hit }: { hit: SearchHit }) {
  const { t } = useLingui();
  switch (hit.kind) {
    case 'task':
      return (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-fg-muted">{hit.projectName}</span>
          <span className="text-fg-disabled">/</span>
          <span className="text-fg-disabled tabular-nums">#{hit.displayId}</span>
          <span className="text-fg truncate">{hit.taskTitle}</span>
          {hit.archived ? (
            <span className="ml-1 inline-flex items-center gap-1 text-[11px] text-fg-disabled">
              <Archive size={10} /> <Trans>archived</Trans>
            </span>
          ) : null}
        </div>
      );
    case 'backlog':
      return (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-fg-muted">{hit.projectName}</span>
          <span className="text-fg-disabled">/</span>
          <span className="text-fg-disabled"><Trans>Backlog</Trans></span>
          <span className="text-fg truncate">{hit.backlogTitle}</span>
        </div>
      );
    case 'session_event':
      return (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-fg-muted">{hit.projectName}</span>
          <span className="text-fg-disabled">/</span>
          <span className="text-fg truncate">{hit.taskTitle}</span>
          <span className="ml-auto text-fg-disabled tabular-nums whitespace-nowrap">
            {formatRelativeTime(new Date(hit.eventTs))}
          </span>
        </div>
      );
    case 'conversation': {
      const turnBadge = turnKindBadge(hit.turnKind);
      // Shown only above one, so the singular form never reads in English.
      const matchCount = hit.matchCount;
      return (
        <div className="flex items-center gap-2 text-xs">
          <MessageSquare size={12} className="flex-shrink-0 text-fg-muted" />
          <span className="text-fg truncate">{hit.taskTitle}</span>
          {/* Matched by meaning, not keywords: a pure-semantic hit carries no
              highlighted term in its snippet, so flag why it surfaced. */}
          {hit.matchKind === 'semantic' && (
            <Tooltip label={t`Matched by meaning`}>
              <span
                className="flex-shrink-0 inline-flex text-accent"
                aria-label={t`Matched by meaning`}
              >
                <Sparkles size={12} />
              </span>
            </Tooltip>
          )}
          {/* The agent name (e.g. "Claude Code") is intentionally omitted: the
              task title already identifies the conversation and the agent is
              visible the moment it opens, so it would only add row noise. */}
          {/* Who spoke in the matched turn, for the non-obvious roles only. */}
          {turnBadge !== null && (
            <span className="ml-1 flex-shrink-0 text-[11px] text-fg-muted bg-surface-hover/60 rounded px-1.5 py-0.5">
              {turnBadge}
            </span>
          )}
          {/* Results are collapsed to one row per conversation; show how many
              turns matched when there is more than one. */}
          {hit.matchCount > 1 && (
            <span className="flex-shrink-0 text-[11px] text-fg-muted whitespace-nowrap">
              <Plural value={matchCount} one="# match" other="# matches" />
            </span>
          )}
          {/* What selecting this hit opens: the live terminal if the session's
              agent is still active (and a task row exists to open), otherwise the
              read-only conversation history. Mirrors the routing in `activate`. */}
          {hit.sessionActive && hit.taskId !== null ? (
            <Tooltip label={t`Opens the active terminal`}>
              <span
                className="ml-1 flex-shrink-0 inline-flex items-center gap-1 text-[11px] rounded px-1.5 py-0.5"
                style={{ color: 'var(--kng-active)', backgroundColor: 'color-mix(in srgb, var(--kng-active) 14%, transparent)' }}
              >
                <Terminal size={10} /> <Trans>Terminal</Trans>
              </span>
            </Tooltip>
          ) : (
            <Tooltip label={t`Opens the conversation history`}>
              <span
                className="ml-1 flex-shrink-0 inline-flex items-center gap-1 text-[11px] text-fg-secondary bg-surface-hover rounded px-1.5 py-0.5"
              >
                <History size={10} /> <Trans>History</Trans>
              </span>
            </Tooltip>
          )}
          {hit.turnTs !== null && (
            <span className="ml-auto text-fg-muted tabular-nums whitespace-nowrap">
              {formatRelativeTime(new Date(hit.turnTs))}
            </span>
          )}
        </div>
      );
    }
    case 'project':
      return (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-fg truncate">{hit.projectName}</span>
          <span className="ml-auto text-fg-disabled truncate">{hit.projectPath}</span>
        </div>
      );
  }
}
