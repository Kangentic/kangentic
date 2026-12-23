import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useOverlayPhase } from '../../hooks/useOverlayPhase';
import { useRegisterOpenOverlay } from '../../utils/overlay-gate';
import { TIER_LABELS } from './settings-tabs';
import type { SettingsTabTier } from './settings-tabs';
import { Pill } from '../Pill';
import { CountBadge } from '../CountBadge';
import { Tooltip } from '../Tooltip';
import { tipLabel } from '../../utils/tooltip';
import { translateText } from '../../i18n/translate';
import type { LocalizedText } from '../../../shared/i18n/text';
import { capitalizeFirstWord } from '../../lib/ipc-error';
import { BESIDE_RAIL_CLASS } from '../layout/app-chrome';
import { useConfigStore } from '../../stores/config-store';

// Re-export scope primitives so consumers can import everything from './shared'.
export { SettingsPanelProvider, useScopedUpdate } from './setting-scope';
export type { SettingScope } from './setting-scope';

/* ── Tab Definition ── */

export interface SettingsTabDefinition {
  id: string;
  /** Resolved where it renders (`translateText`). */
  label: LocalizedText;
  icon: React.ElementType;
  /** 'project' tabs save to the project's override file; 'system' tabs are
   *  shared across all projects and must render with no project open. See
   *  settings-tabs.ts and .claude/rules/settings-tab-scope.md. */
  category: 'project' | 'system';
  /** Sidebar sub-grouping within the System group. See SettingsTabTier. */
  tier?: SettingsTabTier;
}

/* ── Settings Content Props ── */

/** Props passed from SettingsPanel to the unified content component. */
export interface SettingsContentProps {
  activeTab: string;
  isSearching: boolean;
  searchQuery: string;
  matchingTabs: SettingsTabDefinition[];
  navigateToTab: (tabId: string) => void;
  shells: Array<{ name: string; path: string }>;
  fonts: string[];
}

/* ── Panel Shell ── */

interface SettingsPanelShellProps {
  onClose: () => void;
  children: React.ReactNode;
  /** Optional project switcher rendered in the header row. */
  projectSwitcher?: React.ReactNode;
  tabs?: SettingsTabDefinition[];
  activeTab?: string;
  onTabChange?: (tabId: string) => void;
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  tabMatchCounts?: Map<string, number>;
  isSearching?: boolean;
}

export function SettingsPanelShell({ onClose, children, projectSwitcher, tabs, activeTab, onTabChange, searchQuery, onSearchChange, tabMatchCounts, isSearching }: SettingsPanelShellProps) {
  const { t } = useLingui();
  const { requestClose, backdropClassName, contentClassName, onAnimationEnd } = useOverlayPhase(
    onClose,
    { variant: 'panel' },
  );
  const backdropMouseDown = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // The dim stops at the status bar's top while it shows, and runs to the window's
  // bottom when the user hid it, as the pages the rail opens do.
  const statusBarVisible = useConfigStore((state) => state.config.statusBarVisible !== false);
  // While the settings panel is open no toast takes a click (ToastContainer).
  useRegisterOpenOverlay();

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Ctrl+F / Cmd+F focuses search input
      if ((event.ctrlKey || event.metaKey) && event.key === 'f' && onSearchChange) {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (event.key === 'Escape') {
        // A dialog a tab opened (a confirm, the Workflow agent prompt's editor)
        // owns Escape while it is open: both listeners are bubble-phase on
        // `document` and this one was registered first, so without this one
        // keystroke closed the dialog AND the panel under it. A dialog the tab
        // portaled to the body marks its portal `data-settings-layer`.
        if (panelRef.current?.querySelector('[data-base-dialog]')) return;
        if (document.querySelector('[data-settings-layer] [data-base-dialog]')) return;
        // If searching, clear search first instead of closing
        if (isSearching && onSearchChange) {
          onSearchChange('');
          return;
        }
        requestClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [requestClose, isSearching, onSearchChange]);

  const sectionHeaderClass = 'text-[10px] uppercase tracking-widest text-fg-faint font-semibold px-4';
  const hasProjectTabs = Boolean(tabs?.some((tab) => tab.category === 'project'));

  return (
    // The dim covers the content area only: it starts at the app rail's edge and stops at the
    // title bar and the status bar, so all three stay bright and live while Settings is open.
    // A rail item then closes Settings and goes where it says (`chrome-navigation.ts`); a click
    // on the dim only closes it. `overflow-hidden` clips the drawer's slide at the rail's edge,
    // so it comes out from the rail instead of passing over it.
    <div
      className={`fixed ${BESIDE_RAIL_CLASS} right-0 top-10 ${statusBarVisible ? 'bottom-9' : 'bottom-0'} overflow-hidden bg-black/50 z-50 ${backdropClassName}`}
      onMouseDown={(event) => { backdropMouseDown.current = event.target === event.currentTarget; }}
      onMouseUp={(event) => {
        if (event.target === event.currentTarget && backdropMouseDown.current) requestClose();
        backdropMouseDown.current = false;
      }}
    >
      <div
        ref={panelRef}
        // A drawer floating 8px off the rail, the title bar and the status bar, so it reads as
        // a panel over the app and not a second column beside the rail. As wide as its tab rail
        // plus the content column: the rail sizes to its longest label, which differs by
        // language, and the content column keeps one width so no setting's layout depends on
        // it. Never narrower than the 720px it was, never wider than the room beside the rail.
        className={`absolute left-2 top-2 bottom-2 w-max min-w-[720px] max-w-[calc(100%-1rem)] overflow-hidden rounded-xl bg-surface-raised border border-edge shadow-2xl flex flex-col ${contentClassName}`}
        onAnimationEnd={onAnimationEnd}
        onMouseDown={(event) => event.stopPropagation()}
        data-testid="settings-panel"
      >
        {/* Header */}
        <div className="flex-shrink-0 border-b border-edge">
          <div className="flex items-center justify-between px-6 py-4">
            <div className="flex items-center gap-3">
              <h2 className="text-base font-semibold text-fg"><Trans>Settings</Trans></h2>
              {projectSwitcher}
            </div>
            <button
              onClick={requestClose}
              aria-label={t`Close settings`}
              className="p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Search bar */}
        {onSearchChange && (
          <div className="flex-shrink-0 px-6 py-3 border-b border-edge">
            <div className="relative">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-fg-faint pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery || ''}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder={t`Search settings...`}
                data-testid="settings-search"
                className="w-full bg-surface-control border border-edge-input rounded pl-9 pr-9 py-1.5 text-sm text-fg-tertiary placeholder-fg-muted focus:outline-none focus:border-accent"
              />
              {searchQuery && (
                <button
                  onClick={() => onSearchChange('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-fg-faint hover:text-fg-tertiary rounded transition-colors"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Content */}
        {tabs && activeTab && onTabChange ? (
          <div className="flex-1 flex overflow-hidden">
            {/* Tab sidebar */}
            {/* Sized to its longest label, so no tab name wraps in any language.
                `pb-2`, not `pb-3`: the 4px keep the list from scrolling in a maximized
                2560x1440 window. Any less and the drawer's rounded corner cuts into the
                last tab's highlight. */}
            <div data-testid="settings-tab-list" className="min-w-44 flex-shrink-0 border-r border-edge pt-3 pb-2 space-y-0.5 overflow-y-auto">
              {tabs.map((tab, index) => {
                const Icon = tab.icon;
                const isActive = tab.id === activeTab;
                const matchCount = isSearching && tabMatchCounts ? tabMatchCounts.get(tab.id) : undefined;
                const hasNoMatches = isSearching && (matchCount === undefined || matchCount === 0);
                const isFirstSystemTab = tab.category === 'system' && tabs[index - 1]?.category !== 'system';
                // 'core' is the first, unlabeled tier directly under the System
                // header. Only later tiers get their own header.
                const isNewTier = tab.category === 'system' && tab.tier && tab.tier !== 'core'
                  && tab.tier !== tabs[index - 1]?.tier;
                return (
                  <React.Fragment key={tab.id}>
                    {index === 0 && hasProjectTabs && (
                      <div className={`${sectionHeaderClass} pt-1 pb-1`}><Trans context="settings tab group">Project</Trans></div>
                    )}
                    {isFirstSystemTab && (
                      <>
                        {/* Full-bleed divider: the Project/System boundary is
                            load-bearing (System tabs must work with no project
                            open), so it gets a stronger visual break than the
                            tier headers below. */}
                        <div className="border-t border-edge mt-2" />
                        <div className={`${sectionHeaderClass} pt-2 pb-1`}><Trans context="settings tab group">System</Trans></div>
                      </>
                    )}
                    {isNewTier && (
                      <div className={`${sectionHeaderClass} pt-3 pb-1`}>{translateText(TIER_LABELS[tab.tier as Exclude<SettingsTabTier, 'core'>])}</div>
                    )}
                    {/* No tip: the label names the tab, and the group header
                        above it says whether it saves per project or for all. */}
                    <button
                      data-testid={`settings-tab-${tab.id}`}
                      onClick={() => { if (!hasNoMatches) onTabChange(tab.id); }}
                      className={`w-full flex items-center gap-2.5 pl-4 pr-2 py-2 text-sm transition-colors ${
                        hasNoMatches
                          ? 'opacity-40 cursor-default text-fg-muted'
                          : isActive
                            ? 'text-fg bg-surface-hover font-medium'
                            : 'text-fg-muted hover:text-fg-secondary hover:bg-surface-hover/50'
                      }`}
                    >
                      <Icon size={16} className={isActive && !hasNoMatches ? 'text-accent' : ''} />
                      {/* The match count sits right after the label, tinted
                          from the tab's own tone so it follows hover and the
                          selection. */}
                      <span className="flex flex-1 items-center gap-1.5 text-left">
                        {/* One line: the rail is as wide as its longest label. */}
                        <span className="whitespace-nowrap">{translateText(tab.label)}</span>
                        {/* The count's room is always held, so the rail (and the
                            panel with it) keeps its width while a search runs. */}
                        <span className="inline-flex min-w-7 flex-shrink-0">
                          {isSearching && matchCount !== undefined && matchCount > 0 && (
                            <CountBadge count={matchCount} variant="tinted" size="pill" testId={`settings-search-count-${tab.id}`} />
                          )}
                        </span>
                      </span>
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
            {/* Tab content. The scroller every tab lives in, so a tab of any
                length scrolls at the 900x600 window floor. */}
            {/* The content column's own width (720 less the 176px rail it was drawn
                beside), which the settings cards' one-line budgets are measured
                against. It gives way only when the window is narrower than the panel. */}
            <div className="w-[544px] min-w-0 flex-grow flex flex-col overflow-hidden">
              <div data-testid="settings-content" className="flex-1 overflow-y-auto px-6 py-6 space-y-4">
                {children}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto px-6 py-6 space-y-4">
            {children}
          </div>
        )}
      </div>
    </div>
  );
}

/* ── Search Tab Group Header ── */

/** Tab icon + name as a section divider in search results mode. */
export function SearchTabGroupHeader({ tab, first, onNavigate }: { tab: SettingsTabDefinition; first?: boolean; onNavigate?: (tabId: string) => void }) {
  const Icon = tab.icon;
  return (
    <div className={first ? 'pb-3' : 'pt-4 pb-3 mt-4 -mx-6 px-6 border-t border-edge'}>
      <Pill size="lg" onClick={() => onNavigate?.(tab.id)} className="bg-accent/10 hover:bg-accent/20 transition-colors">
        <Icon size={16} className="text-accent" />
        <span className="text-sm font-semibold text-accent">{translateText(tab.label)}</span>
      </Pill>
    </div>
  );
}

/* ── No Search Results ── */

export function NoSearchResults({ query }: { query: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 text-center">
      <Search size={32} className="text-fg-disabled mb-3" />
      <p className="text-sm text-fg-muted"><Trans>No settings found for &ldquo;{query}&rdquo;</Trans></p>
      <p className="text-xs text-fg-faint mt-1"><Trans>Try a different search term</Trans></p>
    </div>
  );
}

/* The old row components (SectionHeader, SettingRow, SettingToggleRow,
   CompactToggleList) are gone: every tab builds from settings-card.tsx.
   See .claude/rules/settings-card-design.md. */

/* ── Select ── */

interface SelectExtraProps {
  /** Optional icon rendered at the left edge (absolute-positioned). */
  leadingIcon?: React.ReactNode;
  /** Override the chevron size. Defaults to 16. */
  chevronSize?: number;
  /** Override the chevron's right offset (Tailwind class, e.g. "right-2"). */
  chevronClassName?: string;
  /** Override the root wrapper className (defaults to "relative"). */
  wrapperClassName?: string;
}

export function Select({
  children,
  className,
  leadingIcon,
  chevronSize = 16,
  chevronClassName = 'right-3',
  wrapperClassName = 'relative',
  ...props
}: Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'title'> & SelectExtraProps) {
  return (
    <div className={`${wrapperClassName}${props.disabled ? ' opacity-60' : ''}`}>
      {leadingIcon}
      <select
        {...props}
        className={className ?? 'appearance-none bg-surface-control border border-edge-input rounded pl-3 pr-10 py-1.5 text-sm text-fg-tertiary w-full focus:outline-none focus:border-accent disabled:cursor-not-allowed'}
      >
        {children}
      </select>
      <ChevronDown size={chevronSize} className={`absolute ${chevronClassName} top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none`} />
    </div>
  );
}

/* ── Toggle Switch ── */

export function ToggleSwitch({
  checked,
  onChange,
  disabled,
  ariaLabel,
  testId,
  tip,
  disabledReason,
  readOnly,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  /**
   * When true, the switch renders in its current `checked` state but does
   * not respond to clicks. Used for "always on / always off" settings
   * (e.g. crash capture) where visual consistency with neighbouring rows
   * matters but the user is not allowed to change the value.
   */
  disabled?: boolean;
  /**
   * Required wherever the switch stands ALONE, with no adjacent label a
   * screen reader would read as its name. A row of identical unlabelled
   * switches is unusable, and it is also unaddressable from a test.
   */
  ariaLabel?: string;
  testId?: string;
  /** What flipping it does, as its tip, for a switch with no label beside it. */
  tip?: string;
  /** Why a disabled switch is off. It replaces `tip` while the switch is disabled. */
  disabledReason?: string;
  /**
   * The value is real and worth reading, it just is not editable here. The All
   * columns table renders the column page's own switches this way so a row
   * reads like the card that set it.
   *
   * This is a LABEL, not a behavior: it stamps `aria-readonly` and nothing
   * else, so it belongs ALONGSIDE `disabled` rather than instead of it. On its
   * own the switch still takes a click and still sits in the tab order, which
   * in a read-only view is an edit affordance that lies.
   */
  readOnly?: boolean;
}) {
  return (
    <Tooltip label={tipLabel({ disabled, disabledReason, tip })}>
      <button
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        aria-readonly={readOnly ? true : undefined}
        data-testid={testId}
        disabled={disabled}
        onClick={disabled ? undefined : () => onChange(!checked)}
        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-edge-input'
        } ${disabled ? 'opacity-60 cursor-not-allowed' : ''}`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
          }`}
        />
      </button>
    </Tooltip>
  );
}

/**
 * Standard input class for text/number inputs.
 *
 * Fill, border, and value colour all match `FIELD_CONTROL_BASE` (the dialogs'
 * equivalent) so a control looks the same wherever it appears. `fg-tertiary`
 * rather than `fg` for the value: `SettingText` renders a setting's title at
 * full-strength `fg`, so a value at `fg` too leaves the label and the data it
 * labels at identical weight, with no hierarchy between them.
 */
export const INPUT_CLASS = 'bg-surface-control border border-edge-input rounded px-3 py-1.5 text-sm text-fg-tertiary w-full focus:outline-none focus:border-accent';

/**
 * The error a check or probe hit, under the row that ran it: the same square pill
 * as a row's tags (a CLI path's "WSL: Ubuntu"), neutral, in sentence case. The
 * row's own status already says it failed, so this reads as what was reported,
 * not as a form's validation message. The words are the error's own and stay
 * selectable, so they can be pasted into a search. Not `Pill`, which is
 * `select-none` and one line.
 */
export function ReportedError({ error, testId }: { error: string; testId: string }) {
  return (
    <div className="mt-1 flex">
      <span
        className="select-text rounded border border-edge px-2 py-px text-xs leading-[18px] text-fg-muted [overflow-wrap:anywhere]"
        data-testid={testId}
      >
        {capitalizeFirstWord(error)}
      </span>
    </div>
  );
}

export interface SettingTextInputProps {
  /** The persisted value. Flows into the draft whenever the field is not focused. */
  value: string;
  /** Called once per edit, on blur, Enter, or unmount, and only when the value changed. */
  onCommit: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  /** Appended to INPUT_CLASS, for per-field extras like `placeholder-fg-faint`. */
  className?: string;
  /** `password` for a secret. Same commit boundary either way: a username and the
   *  password beside it must not persist on different schedules. */
  type?: 'text' | 'password';
}

/**
 * Text input for a settings row that COMMITS ON BLUR, ENTER, OR UNMOUNT, never per
 * keystroke.
 *
 * Every settings text field used to write on every `onChange`, and a settings write is
 * not cheap: one `config:set` is a synchronous whole-file write in main plus a
 * `config:get` + `config:getGlobal` round trip plus a runtime re-apply. Typing a
 * 40-character CLI path did all of that 40 times, and for `agent.cliPaths` it also
 * invalidated every agent's detection cache and re-ran `agents.list()` per character.
 *
 * Two tabs had already hand-rolled this boundary for their own reasons
 * (`MobileDevicesTab`'s relay address, `ShortcutsTab`'s command fields). This is that
 * same pattern as a shared control, so a new settings field gets the boundary by
 * default rather than by remembering. It is the text-input sibling of `Select`, which
 * `.claude/rules/ui-conventions.md` already requires over a raw `<select>`.
 *
 * The draft re-syncs from `value` only while the field is unfocused. Mid-edit the user
 * owns the text: a project switch or a config reload landing between two keystrokes
 * must not overwrite what they are typing.
 *
 * DO NOT adopt this for a field with an adjacent action button that reads the PERSISTED
 * value: the CLI path (its re-detect button re-probes the saved path) and the remote
 * execution fields (Test connection probes by agent name, so main reads the saved
 * server). Both stay per-keystroke on purpose. Deferring the write there would disable
 * the button while typing AND race the action against the write the blur just started,
 * because the commit is fire-and-forget. Adopting those needs an awaitable commit, which
 * is a bigger change than a boundary.
 */
export function SettingTextInput({
  value, onCommit, placeholder, disabled, ariaLabel, testId, className, type = 'text',
}: SettingTextInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);
  /** The last value we know is persisted, so a blur with no edit writes nothing. */
  const committedRef = useRef(value);

  useEffect(() => {
    committedRef.current = value;
    if (document.activeElement === inputRef.current) return;
    setDraft(value);
  }, [value]);

  const commit = () => {
    if (draft === committedRef.current) return;
    committedRef.current = draft;
    onCommit(draft);
  };

  /** Latest `commit` for the unmount flush below, which must not re-run per render.
   *  Written in an effect, not during render, which `react-hooks/refs` requires. */
  const commitRef = useRef(commit);
  useEffect(() => { commitRef.current = commit; });

  // An unmount is the third way an edit ends, alongside blur and Enter, and it is the
  // only one React fires no event for: removing a focused input dispatches no blur, so
  // `commit` never runs and the draft is discarded. The settings panel unmounts that way
  // on both of its keyboard paths - Escape (SettingsPanelShell's document keydown) and
  // the settings.toggle shortcut (AppLayout's `setSettingsOpen(false)`, which skips the
  // exit animation entirely). A click away blurs first and is unaffected. Before this
  // control the fields wrote per keystroke, so those paths kept the edit; losing it is a
  // regression this boundary introduced rather than a tradeoff it chose.
  //
  // The effect owns no deps on purpose: it must run its cleanup exactly once, at unmount.
  // `commitRef` is what keeps that honest - a `[]` cleanup would otherwise close over the
  // mount-time draft, and listing `onCommit` would re-run the cleanup every render, since
  // every adopting tab passes an inline arrow.
  useEffect(() => () => commitRef.current(), []);

  return (
    <input
      ref={inputRef}
      type={type}
      className={className ? `${INPUT_CLASS} ${className}` : INPUT_CLASS}
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      aria-label={ariaLabel}
      data-testid={testId}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      // Enter blurs rather than committing directly, so there is ONE commit path.
      // Committing here as well would double-write when the blur follows.
      onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
    />
  );
}
