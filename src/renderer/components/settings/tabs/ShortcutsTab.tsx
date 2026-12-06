import React, { useState, useEffect, useCallback, useRef } from 'react';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, useSortable, arrayMove } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Plus, Trash2, GripVertical, ChevronDown, ChevronRight, Hammer, Info } from 'lucide-react';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../../stores/board-store';
import { useToastStore } from '../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import { IconPickerDialog } from '../../dialogs/IconPickerDialog';
import { ShortcutGlyph } from '../../../utils/swimlane-icons';
import { warmIconCatalog } from '../../../utils/icon-registry';
import { useHmrGeneration } from '../../../utils/hmr-generation';
import { IntentKeyboardSensor } from '../../../utils/intent-keyboard-sensor';
import { KEYBOARD_SENSOR_OPTIONS, POINTER_SENSOR_OPTIONS } from '../../../utils/dnd-sensor-options';
import { INPUT_CLASS } from '../shared';
import { SettingsCard, CardTile } from '../settings-card';
import { Pill } from '../../Pill';
import { Tooltip } from '../../Tooltip';
import { SegmentedControl } from '../../SegmentedControl';
import { OverlayPopover } from '../../OverlayPopover';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import type { ShortcutConfig, ShortcutDisplay } from '../../../../shared/types';

interface ShortcutEditState extends ShortcutConfig {
  source: 'team' | 'local';
}

/** Stable ID for dnd-kit (index-based fallback when id is missing). */
function getSortableId(action: ShortcutEditState, index: number): string {
  return action.id ?? `__new_${index}`;
}

type PresetCategory = 'editors' | 'git' | 'files-and-terminal';

/** The Presets menu's category headers, translated where the menu renders. */
const PRESET_CATEGORY_LABELS: Record<PresetCategory, MessageDescriptor> = {
  editors: msg`Editors`,
  git: msg`Git`,
  'files-and-terminal': msg`Files & Terminal`,
};

// Each preset's `label` and `action.label` are app names, and `action.label` is
// written into the user's config, so both stay English in every language.
const PRESETS: { label: string; action: Omit<ShortcutConfig, 'id'>; platform?: string | string[]; category: PresetCategory }[] = [
  // Editors (cross-platform unless noted)
  { label: 'VS Code', category: 'editors', action: { label: 'VS Code', icon: 'code', command: 'code "{{cwd}}"', display: 'both' } },
  { label: 'Cursor', category: 'editors', action: { label: 'Cursor', icon: 'code', command: 'cursor "{{cwd}}"', display: 'both' } },
  { label: 'Zed', category: 'editors', action: { label: 'Zed', icon: 'code', command: 'zed "{{cwd}}"' }, platform: ['darwin', 'linux'] },
  { label: 'Sublime Text', category: 'editors', action: { label: 'Sublime Text', icon: 'code', command: 'subl "{{cwd}}"' } },
  { label: 'WebStorm', category: 'editors', action: { label: 'WebStorm', icon: 'code', command: 'webstorm "{{cwd}}"' } },
  { label: 'IntelliJ IDEA', category: 'editors', action: { label: 'IntelliJ IDEA', icon: 'code', command: 'idea "{{cwd}}"' } },
  { label: 'Visual Studio', category: 'editors', action: { label: 'Visual Studio', icon: 'code', command: 'for /f "usebackq tokens=*" %i in (`"C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe" -latest -property productPath`) do start "" "%i" "{{cwd}}"', display: 'both' }, platform: 'win32' },

  // Git (cross-platform unless noted). GitHub Desktop carries no icon: lucide ships no brand
  // glyphs, so it takes the Hammer default a shortcut with no icon shows.
  { label: 'GitHub Desktop', category: 'git', action: { label: 'GitHub Desktop', command: 'github "{{cwd}}"' }, platform: ['win32', 'darwin'] },
  { label: 'Fork', category: 'git', action: { label: 'Fork', icon: 'git-fork', command: 'fork open "{{cwd}}"' }, platform: 'win32' },
  { label: 'Fork', category: 'git', action: { label: 'Fork', icon: 'git-fork', command: 'open -a Fork "{{cwd}}"' }, platform: 'darwin' },
  { label: 'GitKraken', category: 'git', action: { label: 'GitKraken', icon: 'git-branch', command: 'gitkraken -p "{{cwd}}"' } },
  { label: 'TortoiseGit Log', category: 'git', action: { label: 'TortoiseGit Log', icon: 'git-branch', command: 'TortoiseGitProc /command:log /path:"{{cwd}}"' }, platform: 'win32' },
  { label: 'TortoiseGit Commit', category: 'git', action: { label: 'TortoiseGit Commit', icon: 'git-commit-horizontal', command: 'TortoiseGitProc /command:commit /path:"{{cwd}}"' }, platform: 'win32' },

  // Files & Terminal (platform-specific)
  { label: 'File Explorer', category: 'files-and-terminal', action: { label: 'File Explorer', icon: 'folder-open', command: 'explorer "{{cwd}}"' }, platform: 'win32' },
  { label: 'Finder', category: 'files-and-terminal', action: { label: 'Finder', icon: 'folder-open', command: 'open "{{cwd}}"' }, platform: 'darwin' },
  { label: 'File Manager', category: 'files-and-terminal', action: { label: 'File Manager', icon: 'folder-open', command: 'xdg-open "{{cwd}}"' }, platform: 'linux' },
  { label: 'Windows Terminal', category: 'files-and-terminal', action: { label: 'Windows Terminal', icon: 'terminal', command: 'wt -d "{{cwd}}"' }, platform: 'win32' },
  { label: 'Terminal', category: 'files-and-terminal', action: { label: 'Terminal', icon: 'terminal', command: 'open -a Terminal "{{cwd}}"' }, platform: 'darwin' },
  { label: 'iTerm2', category: 'files-and-terminal', action: { label: 'iTerm2', icon: 'terminal', command: 'open -a iTerm "{{cwd}}"' }, platform: 'darwin' },
  { label: 'Alacritty', category: 'files-and-terminal', action: { label: 'Alacritty', icon: 'terminal', command: 'alacritty --working-directory "{{cwd}}"' } },
];

function getFilteredPresets(): typeof PRESETS {
  const platform = window.electronAPI?.platform;
  return PRESETS.filter((preset) => {
    if (!preset.platform) return true;
    if (Array.isArray(preset.platform)) return preset.platform.includes(platform);
    return preset.platform === platform;
  });
}

/** Strip `source` from edit state to get a plain ShortcutConfig. */
function stripSource({ source: _source, ...rest }: ShortcutEditState): ShortcutConfig {
  return rest;
}

// --- Sortable item component ---

interface SortableActionItemProps {
  action: ShortcutEditState;
  index: number;
  sortableId: string;
  isEditing: boolean;
  iconPickerOpen: boolean;
  onToggleEdit: () => void;
  onRemove: () => void;
  onUpdate: (partial: Partial<ShortcutEditState>) => void;
  onUpdateAndSave: (partial: Partial<ShortcutEditState>) => void;
  onCommitEdit: () => void;
  onOpenIconPicker: () => void;
  onCloseIconPicker: (selectedIcon: string | null) => void;
}

function SortableActionItem({
  action,
  sortableId,
  isEditing,
  iconPickerOpen,
  onToggleEdit,
  onRemove,
  onUpdate,
  onUpdateAndSave,
  onCommitEdit,
  onOpenIconPicker,
  onCloseIconPicker,
}: SortableActionItemProps) {
  const { t } = useLingui();
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: sortableId });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition: transition || undefined,
    opacity: isDragging ? 0.4 : 1,
    zIndex: isDragging ? 10 : undefined,
  };


  return (
    <CardTile ref={setNodeRef} style={style} className="flex flex-col">
      {/* Summary row. The tile draws the fill and insets, so the row adds none.
          The grip leads the row, starting under the card's icon like every
          tile's content. */}
      <div
        className="flex items-center gap-2 cursor-pointer select-none"
        onClick={onToggleEdit}
      >
        {/* light-dismiss-ok: the settings panel mounts as a SIBLING of AppLayout's marked shell
            subtree, so a click anywhere in it resolves to no `data-dismiss-layer` scope and
            cannot dismiss a task window. That is the fail-safe the marker placement buys; this
            `cursor-grab` handle needs no marker of its own. */}
        {/* select-none-ok: the handle draws a grip icon and no text, and it
            inherits the summary row's `select-none` anyway. */}
        <div
          className="flex flex-shrink-0 cursor-grab active:cursor-grabbing text-fg-disabled hover:text-fg-muted"
          {...attributes}
          {...listeners}
          onClick={(event) => event.stopPropagation()}
        >
          <GripVertical size={14} />
        </div>
        <ShortcutGlyph name={action.icon} size={16} className="text-fg-muted flex-shrink-0" />
        <span className="text-sm text-fg font-medium truncate flex-1">{action.label}</span>
        <Tooltip label={action.source === 'team' ? t`Shared with team via kangentic.json` : t`Personal shortcut in kangentic.local.json`}>
          <span
            className={`text-[11px] font-medium px-1.5 py-0.5 rounded ${action.source === 'team' ? 'bg-accent/15 text-accent border border-accent/25' : 'bg-fg-disabled/15 text-fg-muted border border-fg-disabled/25'}`}
          >
            {action.source === 'team'
              ? t({ message: 'Team', context: 'shortcut scope' })
              : t({ message: 'Personal', context: 'shortcut scope' })}
          </span>
        </Tooltip>
        <Tooltip
          label={
            !action.display || action.display === 'menu'
              ? t`Appears in the task detail kebab menu only`
              : action.display === 'both'
                ? t`Appears in both the header bar and kebab menu`
                : t`Appears in the task detail header bar only`
          }
        >
          <span
            className={`text-[11px] font-medium px-1.5 py-0.5 rounded border ${
              action.display === 'both' || !action.display
                ? 'bg-blue-500/15 text-blue-400 border-blue-500/25'
                : 'bg-surface-hover/80 text-fg-faint border-edge-input/50'
            }`}
          >
            {!action.display || action.display === 'menu'
              ? t({ message: 'Menu', context: 'shortcut display' })
              : action.display === 'both'
                ? t({ message: 'Both', context: 'shortcut display' })
                : t({ message: 'Header', context: 'shortcut display' })}
          </span>
        </Tooltip>
        <Tooltip label={t`Remove`}>
          <button
            onClick={(event) => { event.stopPropagation(); onRemove(); }}
            className="p-1 text-fg-disabled hover:text-red-400 transition-colors"
            aria-label={t`Remove`}
          >
            <Trash2 size={14} />
          </button>
        </Tooltip>
      </div>

      {/* Edit form */}
      {isEditing && (
        <div className="mt-3 space-y-3 border-t border-edge-input/50 pt-3">
          {/* Icon + Label on same row */}
          <div className="flex gap-3">
            <div className="flex-shrink-0">
              <label className="text-xs text-fg-muted mb-1 block"><Trans>Icon</Trans></label>
              <button
                type="button"
                onClick={onOpenIconPicker}
                onPointerEnter={warmIconCatalog}
                onFocus={warmIconCatalog}
                className="bg-surface-hover border border-edge-input rounded px-3 py-1.5 text-sm text-fg flex items-center gap-2 cursor-pointer hover:border-fg-faint transition-colors group focus:outline-none focus:border-accent"
              >
                <ShortcutGlyph name={action.icon} size={14} strokeWidth={1.75} className="text-fg-muted flex-shrink-0" />
                <span className="text-xs text-fg-tertiary truncate">
                  {/* i18n-ok: an icon's registry name */}
                  {action.icon ?? 'hammer'}
                </span>
                <ChevronRight size={14} className="text-fg-faint group-hover:text-fg-muted flex-shrink-0 ml-auto" />
              </button>
            </div>
            <div className="flex-1 min-w-0">
              <label className="text-xs text-fg-muted mb-1 block"><Trans context="noun">Label</Trans></label>
              <input
                type="text"
                value={action.label}
                onChange={(event) => onUpdate({ label: event.target.value })}
                onBlur={onCommitEdit}
                className={INPUT_CLASS}
                data-testid="shortcut-label"
              />
            </div>
          </div>

          {iconPickerOpen && (
            <IconPickerDialog
              selectedIcon={action.icon ?? 'hammer'}
              hideNone
              onSelect={(name) => onCloseIconPicker(name)}
              onClose={() => onCloseIconPicker(null)}
            />
          )}

          <div>
            <div className="flex items-center gap-1.5 mb-1">
              <label className="text-xs text-fg-muted"><Trans context="noun">Command</Trans></label>
              <div className="relative group/tip">
                <Info size={12} className="text-fg-disabled cursor-help" />
                <div className="absolute top-full left-0 mt-1.5 px-2.5 py-1.5 bg-surface-raised border border-edge-input rounded-md shadow-xl text-[11px] text-fg-tertiary whitespace-nowrap opacity-0 pointer-events-none group-hover/tip:opacity-100 transition-opacity z-50">
                  {/* i18n-ok: template keywords */}
                  {'{{cwd}}'} {'{{branchName}}'} {'{{taskTitle}}'} {'{{projectPath}}'}
                </div>
              </div>
            </div>
            <input
              type="text"
              value={action.command}
              onChange={(event) => onUpdate({ command: event.target.value })}
              onBlur={onCommitEdit}
              // i18n-ok: an example shell command
              placeholder='code "{{cwd}}"'
              className={`${INPUT_CLASS} font-mono text-xs placeholder-fg-faint`}
              data-testid="shortcut-command"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-fg-muted mb-1 block"><Trans context="noun">Display</Trans></label>
              <SegmentedControl<ShortcutDisplay>
                options={[
                  { value: 'both', label: t({ message: 'Both', context: 'shortcut display' }), tip: t`In the task window header and its menu` },
                  { value: 'header', label: t({ message: 'Header', context: 'shortcut display' }), tip: t`In the task window header only` },
                  { value: 'menu', label: t({ message: 'Menu', context: 'shortcut display' }), tip: t`In the task window menu only` },
                ]}
                value={action.display ?? 'both'}
                onChange={(display) => onUpdateAndSave({ display })}
                ariaLabel={t({ message: 'Display', context: 'noun' })}
                testId="shortcut-display"
                quiet
                fullWidth
              />
            </div>
            <div>
              <label className="text-xs text-fg-muted mb-1 block"><Trans>Scope</Trans></label>
              <SegmentedControl
                options={[
                  { value: 'team', label: t({ message: 'Team', context: 'shortcut scope' }), tip: t`Shared with the team in kangentic.json` },
                  { value: 'local', label: t({ message: 'Personal', context: 'shortcut scope' }), tip: t`Only yours, in kangentic.local.json` },
                ]}
                value={action.source}
                onChange={(newSource) => onUpdateAndSave({ source: newSource })}
                ariaLabel={t`Scope`}
                testId="shortcut-scope"
                quiet
                fullWidth
              />
            </div>
          </div>
        </div>
      )}
    </CardTile>
  );
}

// --- Main tab component ---

export function ShortcutsTab() {
  const { t, i18n } = useLingui();
  const shortcuts = useBoardStore((state) => state.shortcuts);
  // A local editing copy of the store's shortcuts, re-copied whenever the store
  // array changes. Done during render against the array last copied (React's
  // "adjusting state when a prop changes" pattern) rather than in an effect,
  // so the list never paints a stale copy for a frame.
  const [localActions, setLocalActions] = useState<ShortcutEditState[]>(() => shortcuts.map((action) => ({ ...action })));
  const [copiedShortcuts, setCopiedShortcuts] = useState(shortcuts);
  if (shortcuts !== copiedShortcuts) {
    setCopiedShortcuts(shortcuts);
    setLocalActions(shortcuts.map((action) => ({ ...action })));
  }
  const [showPresets, setShowPresets] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [iconPickerIndex, setIconPickerIndex] = useState<number | null>(null);
  const presetsRef = useRef<HTMLDivElement>(null);
  const presetsMenuRef = useRef<HTMLDivElement>(null);

  // Portal + fixed: the settings panel body is an overflow-y-auto scroller, so
  // an in-flow absolute menu was clipped at its bottom edge.
  const { style: presetsStyle, placement: presetsPlacement } = usePopoverPosition(
    presetsRef,
    presetsMenuRef,
    showPresets,
    { mode: 'dropdown', strategy: 'fixed', preferRight: false },
  );

  // The row grip carries dnd-kit's attributes (a Tab stop announced as
  // sortable), so it gets the shared keyboard sensor. Never the stock
  // KeyboardSensor (keyboard-drag-intent.md).
  const sensors = useSensors(
    useSensor(PointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(IntentKeyboardSensor, KEYBOARD_SENSOR_OPTIONS),
  );

  // Click-outside handler for presets dropdown (capture phase to beat scroll containers)
  useEffect(() => {
    if (!showPresets) return;
    // The menu is portaled OUT of presetsRef, so a click inside it must also
    // count as "inside" - otherwise this capture-phase listener unmounts the
    // preset button before its own click fires.
    const handleClickOutside = (event: PointerEvent) => {
      if (
        presetsRef.current && !presetsRef.current.contains(event.target as Node) &&
        (!presetsMenuRef.current || !presetsMenuRef.current.contains(event.target as Node))
      ) {
        setShowPresets(false);
      }
    };
    document.addEventListener('pointerdown', handleClickOutside, true);
    return () => document.removeEventListener('pointerdown', handleClickOutside, true);
  }, [showPresets]);

  const saveActions = useCallback(async (actions: ShortcutEditState[]) => {
    const teamActions = actions.filter((action) => action.source === 'team').map(stripSource);
    const personalActions = actions.filter((action) => action.source === 'local').map(stripSource);

    // Save team and local actions separately. A save is refused when its file
    // exists but cannot be read (merge conflict markers, say), rather than
    // replaced; say so, then reload below so the list shows what is saved.
    try {
      if (teamActions.length > 0 || shortcuts.some((action) => action.source === 'team')) {
        await window.electronAPI.boardConfig.setShortcuts(teamActions, 'team');
      }
      if (personalActions.length > 0 || shortcuts.some((action) => action.source === 'local')) {
        await window.electronAPI.boardConfig.setShortcuts(personalActions, 'local');
      }
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      useToastStore.getState().addToast({
        title: t`Couldn't save shortcuts`,
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    }

    // Reload directly instead of waiting for boardConfig:changed event
    // (which would trigger full column reconciliation unnecessarily)
    await useBoardStore.getState().loadShortcuts();
  }, [shortcuts, t]);

  const updateAndSave = useCallback((index: number, partial: Partial<ShortcutEditState>) => {
    const updated = localActions.map((action, mapIndex) =>
      mapIndex === index ? { ...action, ...partial } : action,
    );
    setLocalActions(updated);
    saveActions(updated);
  }, [localActions, saveActions]);

  const addAction = useCallback((preset?: Omit<ShortcutConfig, 'id'>) => {
    const newAction: ShortcutEditState = {
      // Stays English, like the presets' labels: it is written into the config.
      label: preset?.label ?? 'New Action',
      icon: preset?.icon ?? 'hammer',
      command: preset?.command ?? '',
      display: preset?.display ?? 'both',
      source: 'team',
    };
    const updated = [...localActions, newAction];
    setLocalActions(updated);
    setEditingIndex(updated.length - 1);
    setShowPresets(false);
    saveActions(updated);
  }, [localActions, saveActions]);

  const removeAction = useCallback((index: number) => {
    setLocalActions((previous) => {
      const updated = previous.filter((_action, filterIndex) => filterIndex !== index);
      saveActions(updated);
      return updated;
    });
    setEditingIndex(null);
  }, [saveActions]);

  const updateAction = useCallback((index: number, partial: Partial<ShortcutEditState>) => {
    setLocalActions((previous) =>
      previous.map((action, mapIndex) =>
        mapIndex === index ? { ...action, ...partial } : action,
      ),
    );
  }, []);

  const commitEdit = useCallback(() => {
    setEditingIndex(null);
    saveActions(localActions);
  }, [localActions, saveActions]);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = localActions.findIndex((action, index) => getSortableId(action, index) === active.id);
    const newIndex = localActions.findIndex((action, index) => getSortableId(action, index) === over.id);
    if (oldIndex === -1 || newIndex === -1) return;

    const reordered = arrayMove(localActions, oldIndex, newIndex);
    setLocalActions(reordered);

    // Update editing index to follow the moved item
    if (editingIndex === oldIndex) {
      setEditingIndex(newIndex);
    } else if (editingIndex !== null) {
      if (oldIndex < editingIndex && newIndex >= editingIndex) {
        setEditingIndex(editingIndex - 1);
      } else if (oldIndex > editingIndex && newIndex <= editingIndex) {
        setEditingIndex(editingIndex + 1);
      }
    }

    saveActions(reordered);
  }, [localActions, editingIndex, saveActions]);

  const filteredPresets = getFilteredPresets();
  const sortableIds = localActions.map((action, index) => getSortableId(action, index));
  // Re-key DndContext on HMR; see src/renderer/utils/hmr-generation.ts.
  const hmrGeneration = useHmrGeneration();

  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<Hammer size={16} />}
        label={t`Shortcuts`}
        description={t`Custom commands in the task window's header and menu.`}
        searchIds={['shortcuts']}
      >
      {localActions.length === 0 && (
        <CardTile className="text-sm text-fg-faint"><Trans>No shortcuts configured. Add one below or choose a preset.</Trans></CardTile>
      )}

      <DndContext key={hmrGeneration} sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
            {localActions.map((action, index) => {
              const sortableId = getSortableId(action, index);
              return (
                <SortableActionItem
                  key={sortableId}
                  action={action}
                  index={index}
                  sortableId={sortableId}
                  isEditing={editingIndex === index}
                  iconPickerOpen={iconPickerIndex === index}
                  onToggleEdit={() => setEditingIndex(editingIndex === index ? null : index)}
                  onRemove={() => removeAction(index)}
                  onUpdate={(partial) => updateAction(index, partial)}
                  onUpdateAndSave={(partial) => updateAndSave(index, partial)}
                  onCommitEdit={commitEdit}
                  onOpenIconPicker={() => setIconPickerIndex(index)}
                  onCloseIconPicker={(name) => {
                    if (name) {
                      updateAndSave(index, { icon: name });
                    }
                    setIconPickerIndex(null);
                  }}
                />
              );
            })}
        </SortableContext>
      </DndContext>

      {/* Add action button + presets */}
      <CardTile className="flex items-center gap-2">
        <Pill
          size="lg"
          shape="square"
          onClick={() => addAction()}
          className="text-fg-muted bg-surface-hover/50 hover:bg-surface-hover hover:text-fg-secondary transition-colors"
          data-testid="add-shortcut"
        >
          <Plus size={14} />
          <Trans>Add shortcut</Trans>
        </Pill>

        <div className="relative" ref={presetsRef}>
          <Pill
            size="lg"
            shape="square"
            onClick={() => setShowPresets(!showPresets)}
            className="text-fg-muted bg-surface-hover/50 hover:bg-surface-hover hover:text-fg-secondary transition-colors"
            data-testid="shortcut-presets"
          >
            <Trans>Presets</Trans>
            <ChevronDown size={12} />
          </Pill>
          <OverlayPopover
            open={showPresets}
            popoverRef={presetsMenuRef}
            style={presetsStyle}
            portal
            transformOrigin={presetsPlacement.vertical === 'above' ? 'bottom left' : 'top left'}
            className="fixed z-[2147483646] min-w-[200px] max-h-[320px] overflow-y-auto bg-surface-raised border border-edge-input rounded-md shadow-xl py-1"
            data-testid="shortcut-presets-menu"
          >
            {(() => {
              return filteredPresets.map((preset, index) => {
                // A category header opens each run of presets sharing a
                // category: compare against the previous entry rather than an
                // accumulator mutated inside the map, which is a reassignment
                // the compiler rules cannot prove stays inside this render.
                const showHeader = index === 0 || preset.category !== filteredPresets[index - 1].category;
                return (
                  <React.Fragment key={`${preset.label}-${preset.platform ?? 'all'}-${index}`}>
                    {showHeader && (
                      <div className={`px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-fg-disabled ${index > 0 ? 'mt-1 border-t border-edge-input/50 pt-1.5' : ''}`}>
                        {i18n._(PRESET_CATEGORY_LABELS[preset.category])}
                      </div>
                    )}
                    <button
                      onClick={() => addAction(preset.action)}
                      className="w-full text-left px-3 py-1.5 text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg transition-colors flex items-center gap-2"
                    >
                      <ShortcutGlyph name={preset.action.icon} size={14} />
                      {preset.label}
                    </button>
                  </React.Fragment>
                );
              });
            })()}
          </OverlayPopover>
        </div>
      </CardTile>
      </SettingsCard>
    </div>
  );
}
