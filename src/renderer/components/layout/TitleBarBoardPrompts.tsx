import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLingui } from '@lingui/react/macro';
import { ChevronDown, LoaderCircle, MessageSquareText } from 'lucide-react';
import { DEFAULT_BOARD_PROMPT_ICON, resolveBoardPrompts } from '../../../shared/board-prompts';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { boardPromptName } from '../../utils/board-prompt-name';
import { ensureIcons, getIconCatalogVersion, resolveIcon, subscribeIconCatalog } from '../../utils/icon-registry';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { IconSlot } from '../IconSlot';
import { OverlayPopover } from '../OverlayPopover';
import { Tooltip } from '../Tooltip';

/** Pins the title bar shows; the rest stay in the menu. The second gives way first on a narrow bar. */
const MAX_TITLE_BAR_PINS = 2;

const BUTTON_CLASS = 'flex h-7 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-edge px-2 text-xs font-medium text-fg-muted hover:bg-surface-hover/50 hover:text-fg';

interface TitleBarBoardPromptsProps {
  projectId: string;
  projectPath: string;
  pendingPromptId?: string;
  onLaunch: (projectId: string, promptId: string) => void;
}

export function TitleBarBoardPrompts({ projectId, projectPath, pendingPromptId, onLaunch }: TitleBarBoardPromptsProps) {
  const { t } = useLingui();
  const buttonLabel = t`Board Prompts`;
  const [library, setLibrary] = useState<unknown>();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const { style } = usePopoverPosition(triggerRef, popoverRef, open, { mode: 'dropdown', strategy: 'fixed' });

  // The title-bar cluster is keyed by project. Settings may edit a different
  // board, so the title bar reads the overrides for its own registered project.
  useEffect(() => {
    let revision = 0;
    // Every config change fires this, most of them for other keys: keep the list's
    // identity unless the prompts themselves changed, so the menu does not rebuild.
    let lastRead: string | undefined;
    const read = (): void => {
      const requested = ++revision;
      void window.electronAPI.config.getProjectOverridesByPath(projectPath).then((overrides) => {
        if (requested !== revision) return;
        const serialized = JSON.stringify(overrides?.boardPrompts ?? null);
        if (serialized === lastRead) return;
        lastRead = serialized;
        setLibrary(overrides?.boardPrompts);
      }).catch((error: unknown) => {
        reportRendererFailure('title_bar', 'read_board_prompts', error);
      });
    };
    const unsubscribe = window.electronAPI.config.onChanged(read);
    read();
    return () => {
      revision++;
      unsubscribe();
    };
  }, [projectPath]);

  const prompts = useMemo(() => resolveBoardPrompts(library), [library]);
  const pins = useMemo(() => prompts.filter((prompt) => prompt.pin !== 'off').slice(0, MAX_TITLE_BAR_PINS), [prompts]);
  useSyncExternalStore(subscribeIconCatalog, getIconCatalogVersion);
  useEffect(() => {
    // Loading a non-core icon uses the existing lazy catalog. Its fallback remains usable.
    // report-ok: the catalog reports its own failed import.
    void ensureIcons((open ? prompts : pins).map((prompt) => prompt.icon))?.catch(() => undefined);
  }, [open, pins, prompts]);

  useLayoutEffect(() => {
    if (open) popoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const popover = popoverRef.current;
      if (!popover?.contains(document.activeElement)) return;
      if (event.key === 'Tab') {
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...popover.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      if (items.length === 0) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? items.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const launch = (promptId: string): void => {
    if (pendingPromptId) return;
    if (open) triggerRef.current?.focus();
    setOpen(false);
    onLaunch(projectId, promptId);
  };
  const fallbackIcon = resolveIcon(DEFAULT_BOARD_PROMPT_ICON) ?? MessageSquareText;

  return (
    <>
      <Tooltip label={open ? '' : t`Run a saved prompt in a new Command Terminal`}>
        <button
          ref={triggerRef}
          type="button"
          className={BUTTON_CLASS}
          aria-label={buttonLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-busy={pendingPromptId !== undefined}
          data-testid="board-prompts-picker"
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown') return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <IconSlot size={15}>
            {pendingPromptId ? <LoaderCircle size={15} className="animate-spin" /> : <MessageSquareText size={15} />}
          </IconSlot>
          <ChevronDown size={12} />
        </button>
      </Tooltip>
      {/* On a narrow title bar, the labels give way first, then the second pin. */}
      {pins.map((prompt, index) => {
        const name = boardPromptName(prompt);
        const PromptIcon = resolveIcon(prompt.icon) ?? fallbackIcon;
        const showLabel = prompt.pin === 'label';
        return (
          <Tooltip key={prompt.id} label={t`Run ${name} in a new Command Terminal`}>
            <button
              type="button"
              className={`${BUTTON_CLASS} ${index === 1 ? 'hidden @[1100px]/title-bar:flex' : ''}`}
              aria-label={name}
              aria-disabled={pendingPromptId !== undefined}
              aria-busy={pendingPromptId === prompt.id}
              data-testid={`board-prompt-pin-${prompt.id}`}
              onClick={() => launch(prompt.id)}
            >
              <IconSlot size={15}>
                {pendingPromptId === prompt.id ? <LoaderCircle size={15} className="animate-spin" /> : <PromptIcon size={15} />}
              </IconSlot>
              {showLabel && <span className="hidden max-w-28 truncate @[1160px]/title-bar:block">{name}</span>}
            </button>
          </Tooltip>
        );
      })}
      <OverlayPopover
        open={open}
        inert={!open}
        popoverRef={popoverRef}
        style={style}
        portal
        role="menu"
        id={menuId}
        className="fixed z-[2147483646] w-64 max-h-[min(24rem,var(--popover-available-height,24rem))] overflow-y-auto rounded-md border border-edge-input bg-surface-raised py-1 shadow-xl"
        data-testid="board-prompts-menu"
      >
        {prompts.map((prompt) => {
          const name = boardPromptName(prompt);
          const PromptIcon = resolveIcon(prompt.icon) ?? fallbackIcon;
          return (
            <button
              key={prompt.id}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-secondary hover:bg-surface-hover focus:bg-surface-hover"
              aria-label={name}
              aria-disabled={pendingPromptId !== undefined}
              data-testid={`board-prompt-option-${prompt.id}`}
              onClick={() => launch(prompt.id)}
            >
              <PromptIcon size={15} className="shrink-0" />
              <span className="truncate">{name}</span>
            </button>
          );
        })}
      </OverlayPopover>
    </>
  );
}
