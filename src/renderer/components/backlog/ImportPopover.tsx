import React, { useState, useRef, useEffect } from 'react';
import { Download, Plus, Trash2, ChevronRight, Ellipsis, Pencil, KeyRound } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { translateText } from '../../i18n/translate';
import { usePopoverPosition } from '../../hooks/usePopoverPosition';
import { OverlayPopover } from '../OverlayPopover';
import { Tooltip } from '../Tooltip';
import { KebabMenu, KebabMenuItem } from '../KebabMenu';
import { PROVIDERS, getProviderForSource, getSavedSourceLabel, getSourceIcon, getSourceTypeOption } from './import-providers';
import type { Provider, ProviderAuthStatus, SourceTypeOption } from './import-providers';
import { ImportSourceForm } from './ImportSourceForm';
import { ImportSubmenuBack, ImportSubmenuHeader } from './ImportSubmenu';
import { labelFromSourceText } from './import-source-label';
import type { BoardConnectPrefill, ImportSource } from '../../../shared/types';
import type { ToolbarControlCollapse } from '../board/toolbar-collapse';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { afterSignInSaved } from '../../utils/after-sign-in-saved';
import { describeIpcError, ipcErrorClassName } from '../../lib/ipc-error';
import { SIGN_IN_REFUSED_ERROR_NAME } from '../../../shared/error-reporting/refusal';

interface ImportPopoverProps {
  onOpenImportDialog: (source: ImportSource) => void;
  /**
   * Passed only by the backlog toolbar, where the trigger sheds its text at the
   * row's collapse step (toolbar-collapse.ts). It is a prop rather than a class
   * baked into this component because this popover has a second mount site
   * (`BacklogView`'s empty state), outside the toolbar row, where the button
   * shows its label at every width.
   */
  collapse?: ToolbarControlCollapse;
  /** True while the collapse step hides the label, so the tip names the icon-only button. */
  labelHidden?: boolean;
}

// --- Add source flow phases ---
// 'edit' is a saved source's form: its link or folder read-only, its Label editable.
type AddPhase = 'provider' | 'sourceType' | 'url' | 'edit';

/** The saved-source row menu, portaled to the body; the popover's own dismissals yield to it. */
const SOURCE_MENU_TEST_ID = 'import-source-menu';
const SOURCE_MENU_TRIGGER_PREFIX = 'import-source-menu-btn-';

/** True while a saved row's menu is open, so its Escape and its clicks stay the menu's. */
function sourceMenuIsOpen(): boolean {
  return document.querySelector(`[data-testid^="${SOURCE_MENU_TRIGGER_PREFIX}"][aria-expanded="true"]`) !== null;
}

export function ImportPopover({ onOpenImportDialog, collapse, labelHidden = false }: ImportPopoverProps) {
  const { t } = useLingui();
  const importTasksLabel = t`Import Tasks`;
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<ImportSource[]>([]);

  // Add source state
  const [addPhase, setAddPhase] = useState<AddPhase | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<Provider | null>(null);
  const [selectedSourceType, setSelectedSourceType] = useState<SourceTypeOption | null>(null);
  const [newSourceUrl, setNewSourceUrl] = useState('');
  // The Label every task the source imports gets. Prefilled from the link or
  // folder until the user types in it.
  const [taskLabel, setTaskLabel] = useState('');
  const [taskLabelEdited, setTaskLabelEdited] = useState(false);
  // The name a source type with none of its own asks for (`SourceTypeOption.named`).
  const [sourceName, setSourceName] = useState('');
  // The saved source the edit form is for.
  const [editingSource, setEditingSource] = useState<ImportSource | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The picked provider's Connect dialog (`provider.auth.SetupDialog`). Opened
  // when the user picks a provider that signs in through Kangentic and has no
  // sign-in saved, when a source picker's list fails on sign-in, or, for a
  // provider whose sign-in belongs to the site a link names (`checksPastedLink`:
  // Jira, GitLab), from Connect for that link's site. The dialog checks and saves
  // the credential end to end.
  //
  // The state names the provider it was opened for, and the dialog shows only
  // while that provider is the one picked. A plain open flag outlived the step
  // that set it: the popover sits above the dialog's backdrop, so a click on its
  // Back or on another provider changed the step under the open dialog, and the
  // flag then opened Connect for whichever sign-in provider was picked next
  // (GitLab over an empty form, Linear while connected). A provider pick, Back
  // and a reset clear it (`clearSetupDialog`), and the popover is inert while it
  // shows, so no other step change can happen under it.
  const [setupDialogProviderId, setSetupDialogProviderId] = useState<string | null>(null);
  const [setupDialogError, setSetupDialogError] = useState<string | null>(null);
  const [setupDialogPrefill, setSetupDialogPrefill] = useState<BoardConnectPrefill | undefined>(undefined);
  // Why Connect opened on a sign-in that works (a read-only one), shown muted in the dialog.
  const [setupDialogNotice, setSetupDialogNotice] = useState<string | null>(null);
  // True when Connect opened the dialog for a pasted link: once it saves, the add continues.
  const connectAfterSignInRef = useRef(false);
  // The link whose add stopped on a read-only sign-in. A read-only sign-in still
  // imports, so closing Connect without replacing it carries the add on.
  const readOnlyAddUrlRef = useRef<string | null>(null);
  // True when a saved source's Reconnect opened the dialog: saved or closed, it returns to the list.
  const reconnectingSourceRef = useRef(false);
  // The provider most recently picked, so a slow sign-in check for an earlier
  // pick cannot open a dialog or advance a step the user has left.
  const latestPickRef = useRef<string | null>(null);
  // Bumped after a Connect so a source picker that failed on sign-in loads again.
  const [pickerGeneration, setPickerGeneration] = useState(0);

  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);

  // Portal + fixed: the BacklogView empty-state mount sits inside the backlog
  // content well's `overflow-hidden` (AppLayout), which clipped the in-flow
  // absolute popover. The ViewToggle toolbar mount is unclipped either way.
  const { style } = usePopoverPosition(
    buttonRef as React.RefObject<HTMLElement>,
    popoverRef as React.RefObject<HTMLElement>,
    open,
    { mode: 'dropdown', strategy: 'fixed' },
  );

  // Load sources when popover opens
  useEffect(() => {
    if (!open) return;
    // report-ok: main's IPC wrap reports a handler's rejection, and the popover lists the
    // sources it already had.
    window.electronAPI.backlog.importSourcesList().then(setSources).catch(() => {});
  }, [open]);

  // Focus URL input when entering URL phase
  // A named source type focuses its Name, the form's first field, itself.
  useEffect(() => {
    if (addPhase === 'url' && !selectedSourceType?.named) urlInputRef.current?.focus();
  }, [addPhase, selectedSourceType]);

  const setupDialogShowing = setupDialogProviderId !== null
    && selectedProvider?.id === setupDialogProviderId
    && Boolean(selectedProvider.auth);

  const clearSourceForm = () => {
    setNewSourceUrl('');
    setSourceName('');
    setTaskLabel('');
    setTaskLabelEdited(false);
    setError(null);
  };

  /** The line Connect shows over a sign-in that can read but not create merge requests. */
  const readOnlyNotice = (): string => t`This sign-in can only read. Connect again to create merge requests.`;

  /** The "Reconnect <provider>" menu item for a saved source whose provider offers it, else null. */
  const reconnectItemFor = (saved: ImportSource, closeMenu: () => void) => {
    const provider = getProviderForSource(saved.source);
    if (!provider?.auth?.reconnect) return null;
    const providerName = translateText(provider.label);
    return (
      <KebabMenuItem
        icon={<KeyRound size={12} />}
        label={t`Reconnect ${providerName}`}
        onClick={() => { closeMenu(); void handleReconnectSource(saved); }}
        data-testid={`reconnect-source-${saved.id}`}
      />
    );
  };

  // Setters and a ref only, so the effects below that reach it through
  // `resetAddFlow` stay stable.
  const clearSetupDialog = () => {
    setSetupDialogProviderId(null);
    setSetupDialogError(null);
    setSetupDialogPrefill(undefined);
    setSetupDialogNotice(null);
    connectAfterSignInRef.current = false;
    readOnlyAddUrlRef.current = null;
    reconnectingSourceRef.current = false;
  };

  // Back to the bare provider list. The pick ref is cleared with the selection,
  // so a sign-in check still running for the provider left behind is dropped.
  const returnToProviderList = () => {
    clearSetupDialog();
    setSelectedProvider(null);
    setSelectedSourceType(null);
    latestPickRef.current = null;
    setError(null);
    setAddPhase('provider');
  };

  // Declared ahead of the effects that call it. They only ran it from
  // listeners, after it existed, but that is a timing accident the compiler
  // rules read as a use before declaration.
  const resetAddFlow = () => {
    setAddPhase(null);
    setSelectedProvider(null);
    setSelectedSourceType(null);
    setEditingSource(null);
    // The form's setters inline, not `clearSourceForm()`: only setters keep this stable for the effects below.
    setNewSourceUrl('');
    setSourceName('');
    setTaskLabel('');
    setTaskLabelEdited(false);
    setError(null);
    clearSetupDialog();
    latestPickRef.current = null;
  };

  const handleBackFromUrl = () => {
    clearSourceForm();
    if (selectedProvider?.sourceTypes.length === 1) {
      returnToProviderList();
      return;
    }
    clearSetupDialog();
    setSelectedSourceType(null);
    setAddPhase('sourceType');
  };

  const handleBackFromSourceType = returnToProviderList;

  // Leaving the edit form is the same reset as leaving the add flow.
  const handleBackFromEdit = resetAddFlow;

  // Close on click outside
  useEffect(() => {
    if (!open) return;
    const handleClick = (event: MouseEvent) => {
      // When a provider's Connect dialog is open, clicks land inside the dialog
      // (which renders as a sibling of popoverRef). Don't treat those as
      // outside the popover - the dialog owns its own dismissal behavior.
      if (setupDialogShowing) return;
      const target = event.target as Node;
      // A saved row's menu is portaled to the body, so a click in it is not outside.
      if (target instanceof Element && target.closest(`[data-testid="${SOURCE_MENU_TEST_ID}"]`)) return;
      if (
        popoverRef.current && !popoverRef.current.contains(target) &&
        buttonRef.current && !buttonRef.current.contains(target)
      ) {
        setOpen(false);
        resetAddFlow();
      }
    };
    document.addEventListener('mousedown', handleClick, true);
    return () => document.removeEventListener('mousedown', handleClick, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetAddFlow touches only state setters and refs, so a re-created copy needs no new listener
  }, [open, setupDialogShowing]);

  // Escape steps back one phase. Each step's Back row runs the same handler.
  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      // While a provider's Connect dialog is open, let it own Escape entirely.
      // Otherwise the popover would rewind its phase underneath the dialog.
      if (setupDialogShowing) return;
      if (event.key !== 'Escape') return;
      // An open row menu takes this Escape (KebabMenu closes itself on it); this
      // listener was registered first, so it has to step aside by hand.
      if (sourceMenuIsOpen()) return;
      event.stopPropagation();
      if (addPhase === 'url') {
        handleBackFromUrl();
      } else if (addPhase === 'edit') {
        handleBackFromEdit();
      } else if (addPhase === 'sourceType') {
        handleBackFromSourceType();
      } else if (addPhase === 'provider') {
        resetAddFlow();
      } else {
        setOpen(false);
      }
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
    // The back handlers are re-created each render and read only state setters and the current phase.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, addPhase, setupDialogShowing, selectedProvider]);

  /** Open the add form for `sourceType` with `value` filled in (a folder the system dialog picked). */
  const openSourceForm = (sourceType: SourceTypeOption, value = '') => {
    setSelectedSourceType(sourceType);
    setNewSourceUrl(value);
    setSourceName('');
    // A command's last word is no label, so a named source starts with none.
    setTaskLabel(sourceType.named ? '' : labelFromSourceText(value));
    setTaskLabelEdited(false);
    setError(null);
    setAddPhase('url');
  };

  /**
   * Advance past the provider selection step to either sourceType or url,
   * matching the single-sourceType fast-path in handleSelectProvider.
   */
  const advanceAfterProvider = (provider: Provider) => {
    if (provider.sourceTypes.length === 1 && !provider.sourceTypes[0].folder) {
      openSourceForm(provider.sourceTypes[0]);
    } else {
      setAddPhase('sourceType');
    }
  };

  const handleSelectProvider = async (provider: Provider) => {
    if (!provider.available) return;
    clearSetupDialog();
    latestPickRef.current = provider.id;
    setSelectedProvider(provider);
    setError(null);

    // Asked with no link, every provider answers whether any sign-in is saved
    // for it. A provider with none opens Connect now. One whose sign-in belongs
    // to a site (`checksPastedLink`: Jira, GitLab) also checks the pasted link's
    // own site when Connect is clicked (handleConnect).
    if (provider.auth) {
      let connected: boolean;
      try {
        connected = (await provider.auth.getStatus()).connected;
      } catch (statusError) {
        reportRendererFailure('backlog', 'import-auth-status', statusError);
        connected = false;
      }
      // The user picked something else, or left, while the check ran.
      if (latestPickRef.current !== provider.id) return;
      if (!connected) {
        // Not connected yet: open the provider's Connect dialog. Once it
        // saves a working credential it calls onSaved and we advance.
        setSetupDialogProviderId(provider.id);
        return;
      }
    }

    advanceAfterProvider(provider);
  };

  const handleSetupDialogSaved = () => {
    void afterSignInSaved();
    setSetupDialogProviderId(null);
    setSetupDialogError(null);
    setSetupDialogNotice(null);
    if (reconnectingSourceRef.current) {
      // A saved source's sign-in was replaced: back to the source list.
      resetAddFlow();
      return;
    }
    if (connectAfterSignInRef.current) {
      // Signed in for the pasted link's site: carry on adding that source.
      const pendingUrl = readOnlyAddUrlRef.current ?? undefined;
      connectAfterSignInRef.current = false;
      readOnlyAddUrlRef.current = null;
      void handleConnect(pendingUrl);
      return;
    }
    if (addPhase === 'url') {
      // Reconnected from a source picker whose list failed: load it again.
      setPickerGeneration((previous) => previous + 1);
      return;
    }
    if (selectedProvider) advanceAfterProvider(selectedProvider);
  };

  const handleSetupDialogClosed = () => {
    setSetupDialogProviderId(null);
    setSetupDialogError(null);
    setSetupDialogNotice(null);
    if (reconnectingSourceRef.current) {
      resetAddFlow();
      return;
    }
    const readOnlyAddUrl = readOnlyAddUrlRef.current;
    if (readOnlyAddUrl !== null) {
      // Kept the read-only sign-in: it still imports, so the add goes on with it.
      connectAfterSignInRef.current = false;
      readOnlyAddUrlRef.current = null;
      void handleConnect(readOnlyAddUrl, { readOnlyAccepted: true });
      return;
    }
    if (connectAfterSignInRef.current) {
      // Opened from a pasted link: stay on the link so the user can try again.
      connectAfterSignInRef.current = false;
      return;
    }
    // User dismissed the Connect dialog without connecting. Drop the selection
    // so they're back on the bare provider list instead of a half-completed flow.
    returnToProviderList();
  };

  const handlePickerAuthFailed = (message: string) => {
    if (!selectedProvider) return;
    connectAfterSignInRef.current = false;
    setSetupDialogError(message);
    setSetupDialogPrefill(undefined);
    setSetupDialogProviderId(selectedProvider.id);
  };

  const handleSelectSourceType = (sourceType: SourceTypeOption) => {
    if (sourceType.folder) {
      void handlePickFolder(sourceType);
      return;
    }
    openSourceForm(sourceType);
  };

  /**
   * A source added by folder opens the system folder dialog at once. The chosen
   * folder fills the form, which waits for Connect so its Label can be set. A
   * cancel leaves the source types up.
   */
  const handlePickFolder = async (sourceType: SourceTypeOption) => {
    if (!sourceType.folder || loading) return;
    setError(null);
    let folder: string | null;
    try {
      folder = await window.electronAPI.dialog.selectFolder({ title: translateText(sourceType.folder.dialogTitle) });
    } catch (pickError) {
      reportRendererFailure('backlog', 'import-select-folder', pickError);
      return;
    }
    if (folder) openSourceForm(sourceType, folder);
  };

  const handleSourceValueChange = (value: string) => {
    setNewSourceUrl(value);
    if (!taskLabelEdited && !selectedSourceType?.named) setTaskLabel(labelFromSourceText(value));
  };

  const handleTaskLabelChange = (value: string) => {
    setTaskLabel(value);
    setTaskLabelEdited(true);
  };

  /**
   * Add the source at `url`: the form's link or folder, or the one a source
   * picker hands over. `readOnlyAccepted`: the user already saw a read-only
   * sign-in's notice and kept it.
   */
  const handleConnect = async (pickedUrl?: string, { readOnlyAccepted = false }: { readOnlyAccepted?: boolean } = {}) => {
    const sourceUrl = (pickedUrl ?? newSourceUrl).trim();
    const sourceType = selectedSourceType;
    if (!sourceUrl || !sourceType || loading) return;
    if (sourceType.named && !sourceName.trim()) return;
    setLoading(true);
    setError(null);

    // What Connect fills in again if the saved sign-in for this link's site turns out to be refused.
    let savedSignInPrefill: BoardConnectPrefill | undefined;
    const provider = selectedProvider;
    const auth = provider?.auth;

    try {
      // A sign-in that belongs to a site is checked against the site the pasted link names.
      if (provider && auth?.checksPastedLink) {
        const status = await auth.getStatus(sourceUrl);
        if (status.reason === 'ambiguous-site') {
          setError(t`Paste a search link so the site is known.`);
          return;
        }
        savedSignInPrefill = status.prefill;
        if (!status.connected) {
          connectAfterSignInRef.current = true;
          setSetupDialogError(null);
          setSetupDialogPrefill(status.prefill);
          setSetupDialogProviderId(provider.id);
          return;
        }
        if (status.readOnly && !readOnlyAccepted) {
          connectAfterSignInRef.current = true;
          readOnlyAddUrlRef.current = sourceUrl;
          setSetupDialogError(null);
          setSetupDialogNotice(readOnlyNotice());
          setSetupDialogPrefill(status.prefill);
          setSetupDialogProviderId(provider.id);
          return;
        }
      }

      // Check CLI availability first
      const cliStatus = await window.electronAPI.backlog.importCheckCli(sourceType.value);
      if (!cliStatus.available || !cliStatus.authenticated) {
        setError(cliStatus.error ?? t`CLI not available or not authenticated`);
        setLoading(false);
        return;
      }

      // A source picker connects on pick and shows no Label; Edit source sets one later.
      const formTaskLabel = sourceType.picker ? '' : taskLabel.trim();
      const source = await window.electronAPI.backlog.importSourcesAdd({
        source: sourceType.value,
        url: sourceUrl,
        ...(formTaskLabel ? { taskLabel: formTaskLabel } : {}),
        ...(sourceType.named ? { name: sourceName.trim() } : {}),
      });

      setSources((previous) => (previous.some((existing) => existing.id === source.id) ? previous : [...previous, source]));
      resetAddFlow();
      setOpen(false);
      onOpenImportDialog(source);
    } catch (addError: unknown) {
      // report-ok: main's IPC wrap reports a handler's rejection and skips a refusal such as
      // a refused sign-in, and the popover shows the reason inline.
      const reason = describeIpcError(addError, t`Failed to add source`);
      setError(reason);
      // A sign-in is saved for this site and the provider refused it. `getStatus`
      // only says one is saved, so without this the popover showed the refusal and
      // had no way to replace the sign-in. Open Connect with the provider's reason,
      // as a source picker does when its list fails on sign-in.
      if (provider && auth?.checksPastedLink && ipcErrorClassName(addError) === SIGN_IN_REFUSED_ERROR_NAME) {
        connectAfterSignInRef.current = true;
        setSetupDialogError(reason);
        setSetupDialogPrefill(savedSignInPrefill);
        setSetupDialogProviderId(provider.id);
      }
    } finally {
      setLoading(false);
    }
  };

  /** Open Connect for a saved source's site, to replace its sign-in. */
  const handleReconnectSource = async (source: ImportSource) => {
    const provider = getProviderForSource(source.source);
    const auth = provider?.auth;
    if (!provider || !auth?.reconnect) return;
    let status: ProviderAuthStatus | null = null;
    try {
      status = await auth.getStatus(source.url);
    } catch (statusError) {
      reportRendererFailure('backlog', 'import-reconnect-status', statusError);
    }
    resetAddFlow();
    setSelectedProvider(provider);
    latestPickRef.current = provider.id;
    reconnectingSourceRef.current = true;
    setSetupDialogNotice(status?.readOnly ? readOnlyNotice() : null);
    setSetupDialogPrefill(status?.prefill);
    setSetupDialogProviderId(provider.id);
  };

  const handleRemoveSource = async (sourceId: string) => {
    try {
      await window.electronAPI.backlog.importSourcesRemove(sourceId);
      setSources((previous) => previous.filter((source) => source.id !== sourceId));
    } catch (removeError) {
      reportRendererFailure('backlog', 'import-remove-source', removeError);
    }
  };

  const handleEditSource = (source: ImportSource) => {
    const provider = getProviderForSource(source.source);
    const sourceType = getSourceTypeOption(source.source);
    if (!provider || !sourceType) return;
    setSelectedProvider(provider);
    setSelectedSourceType(sourceType);
    setEditingSource(source);
    setNewSourceUrl(source.url);
    setSourceName(source.label);
    setTaskLabel(source.taskLabel ?? '');
    setTaskLabelEdited(true);
    setError(null);
    setAddPhase('edit');
  };

  const handleSaveEdit = async () => {
    if (!editingSource || loading) return;
    setLoading(true);
    setError(null);
    try {
      if (selectedSourceType?.named && !sourceName.trim()) return;
      const updated = await window.electronAPI.backlog.importSourcesUpdate({
        id: editingSource.id,
        taskLabel: taskLabel.trim(),
        ...(selectedSourceType?.named ? { name: sourceName.trim() } : {}),
      });
      setSources((previous) => previous.map((source) => (source.id === updated.id ? updated : source)));
      handleBackFromEdit();
    } catch (saveError: unknown) {
      reportRendererFailure('backlog', 'import-update-source', saveError);
      setError(describeIpcError(saveError, t`Couldn't save the source`));
    } finally {
      setLoading(false);
    }
  };

  const handleSourceClick = (source: ImportSource) => {
    setOpen(false);
    onOpenImportDialog(source);
  };

  return (
    <div className="relative shrink-0">
      <Tooltip label={labelHidden ? importTasksLabel : ''} enabled={!open}>
        <button
          ref={buttonRef}
          type="button"
          onClick={() => {
            // Closing from the button starts the next open on the saved list, as
            // an outside click does; it used to reopen on the step left open.
            if (open) resetAddFlow();
            setOpen(!open);
          }}
          aria-label={importTasksLabel}
          className={`flex items-center gap-1.5 py-1.5 text-sm text-fg-muted hover:text-fg border border-edge/50 hover:bg-surface-hover/40 rounded transition-colors ${
            collapse ? collapse.button : 'px-3'
          }`}
          data-testid="import-sources-btn"
        >
          <Download size={14} className="shrink-0" />
          <span className={collapse?.label}>{importTasksLabel}</span>
        </button>
      </Tooltip>

      <OverlayPopover
        open={open}
        popoverRef={popoverRef}
        style={style}
        portal
        // A Connect dialog opened from here is modal, but this portal sits above
        // its backdrop, so it goes inert and dims while one shows. A click on it
        // falls through to the backdrop and closes the dialog.
        inert={setupDialogShowing}
        className={`fixed z-[2147483646] w-80 bg-surface border border-edge rounded-lg shadow-xl transition-opacity ${
          setupDialogShowing ? 'opacity-40' : ''
        }`}
        data-testid="import-popover"
      >
          <div className="px-3 py-2 border-b border-edge">
            <span className="text-xs font-medium text-fg-muted uppercase tracking-wider"><Trans>Import Sources</Trans></span>
          </div>

          {/* Saved sources */}
          {!addPhase && (
            <div className="max-h-48 overflow-y-auto">
              {sources.length === 0 && (
                <div className="px-3 py-4 text-center text-sm text-fg-faint">
                  <Trans>No sources configured. Add one to start.</Trans>
                </div>
              )}
              {sources.map((source) => (
                <div
                  key={source.id}
                  className="flex items-center gap-2.5 px-3 py-2 hover:bg-surface-hover/40 cursor-pointer select-none"
                  onClick={() => handleSourceClick(source)}
                  data-testid={`import-source-${source.id}`}
                >
                  <span className="w-5 flex justify-center text-fg-muted shrink-0">{getSourceIcon(source.source)}</span>
                  <div className="flex-1 min-w-0">
                    <Tooltip label={getSourceTypeOption(source.source)?.folder ? source.url : ''}>
                      <span className="text-sm text-fg truncate block">{source.label}</span>
                    </Tooltip>
                    <span className="text-[11px] text-fg-faint">{getSavedSourceLabel(source)}</span>
                  </div>
                  {/* The row opens the source; a click on its menu, which React bubbles
                      out of the portal too, must not. */}
                  <span className="flex" onClick={(event) => event.stopPropagation()}>
                    <KebabMenu
                      icon={<Ellipsis size={14} />}
                      label={t`Source actions`}
                      triggerClassName="p-1 rounded text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover transition-colors"
                      triggerTestId={`${SOURCE_MENU_TRIGGER_PREFIX}${source.id}`}
                      menuTestId={SOURCE_MENU_TEST_ID}
                    >
                      {(close) => (
                        <>
                          <KebabMenuItem
                            icon={<Pencil size={12} />}
                            label={t`Edit source`}
                            onClick={() => { close(); handleEditSource(source); }}
                            data-testid={`edit-source-${source.id}`}
                          />
                          {reconnectItemFor(source, close)}
                          <KebabMenuItem
                            icon={<Trash2 size={12} />}
                            label={t({ message: 'Remove', context: 'import source menu' })}
                            destructive
                            onClick={() => { close(); void handleRemoveSource(source.id); }}
                            data-testid={`remove-source-${source.id}`}
                          />
                        </>
                      )}
                    </KebabMenu>
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Phase 1: Provider selection */}
          {addPhase === 'provider' && (
            <div>
              {/* Named like the button that opened it; no provider is picked yet, so no logo. */}
              <ImportSubmenuHeader heading={t`Add Source`} />
              {PROVIDERS.map((provider) => (
                <button
                  key={provider.id}
                  type="button"
                  disabled={!provider.available}
                  onClick={() => handleSelectProvider(provider)}
                  className={`flex items-center gap-2.5 w-full px-3 py-2.5 text-left transition-colors ${
                    provider.available
                      ? 'hover:bg-surface-hover/40 cursor-pointer'
                      : 'opacity-40 cursor-not-allowed'
                  }`}
                  data-testid={`import-provider-${provider.id}`}
                >
                  <span className="w-5 flex justify-center text-fg-muted shrink-0">{provider.icon}</span>
                  <div className="flex-1 min-w-0">
                    <span className="text-sm text-fg">{translateText(provider.label)}</span>
                    {provider.comingSoon && (
                      <span className="text-[11px] text-fg-faint ml-2"><Trans>Coming soon</Trans></span>
                    )}
                  </div>
                  {provider.available && <ChevronRight size={14} className="text-fg-faint" />}
                </button>
              ))}
              <ImportSubmenuBack onBack={resetAddFlow} />
            </div>
          )}

          {/* Phase 2: Source type selection within provider */}
          {addPhase === 'sourceType' && selectedProvider && (
            <div>
              <ImportSubmenuHeader icon={selectedProvider.icon} heading={translateText(selectedProvider.label)} />
              {selectedProvider.sourceTypes.map((sourceType) => (
                <button
                  key={sourceType.value}
                  type="button"
                  onClick={() => handleSelectSourceType(sourceType)}
                  disabled={loading}
                  className="flex items-center gap-2.5 w-full px-3 py-2.5 text-left hover:bg-surface-hover/40 transition-colors disabled:opacity-50"
                  data-testid={`import-source-type-${sourceType.value}`}
                >
                  {sourceType.icon && <span className="w-5 flex justify-center text-fg-muted shrink-0">{sourceType.icon}</span>}
                  <div className="flex-1 min-w-0">
                    <span className="text-sm text-fg">{translateText(sourceType.label)}</span>
                    <span className="text-[11px] text-fg-faint block truncate">{translateText(sourceType.description)}</span>
                  </div>
                </button>
              ))}
              {error && (
                <p className="px-3 py-2 border-t border-edge/50 text-xs text-danger break-words" data-testid="import-source-error">{error}</p>
              )}
              <ImportSubmenuBack onBack={handleBackFromSourceType} />
            </div>
          )}

          {/* Phase 3a: a provider that lists its sources (Linear's teams) */}
          {addPhase === 'url' && selectedSourceType?.picker && selectedProvider && (
            <selectedSourceType.picker
              key={pickerGeneration}
              provider={selectedProvider}
              existingSources={sources}
              onPick={(url) => void handleConnect(url)}
              onOpenExisting={handleSourceClick}
              onBack={handleBackFromUrl}
              onAuthFailed={handlePickerAuthFailed}
              busy={loading}
              error={error}
            />
          )}

          {/* Phase 3b: the link or folder, and its Label */}
          {addPhase === 'url' && selectedSourceType && !selectedSourceType.picker && selectedProvider && (
            <ImportSourceForm
              provider={selectedProvider}
              sourceType={selectedSourceType}
              mode="add"
              value={newSourceUrl}
              // A folder the system dialog picked is shown as picked; Back picks again.
              onValueChange={selectedSourceType.folder ? undefined : handleSourceValueChange}
              sourceName={sourceName}
              onSourceNameChange={setSourceName}
              taskLabel={taskLabel}
              onTaskLabelChange={handleTaskLabelChange}
              busy={loading}
              error={error}
              onSubmit={() => void handleConnect()}
              onBack={handleBackFromUrl}
              valueInputRef={urlInputRef}
            />
          )}

          {/* A saved source's Label */}
          {addPhase === 'edit' && editingSource && selectedSourceType && selectedProvider && (
            <ImportSourceForm
              provider={selectedProvider}
              sourceType={selectedSourceType}
              mode="edit"
              value={editingSource.url}
              sourceName={sourceName}
              onSourceNameChange={setSourceName}
              taskLabel={taskLabel}
              onTaskLabelChange={handleTaskLabelChange}
              busy={loading}
              error={error}
              onSubmit={() => void handleSaveEdit()}
              onBack={handleBackFromEdit}
            />
          )}

          {/* Add source button */}
          {!addPhase && (
            <div className="border-t border-edge">
              <button
                type="button"
                onClick={() => setAddPhase('provider')}
                className="flex items-center gap-1.5 w-full px-3 py-2 text-sm text-fg-muted hover:text-fg hover:bg-surface-hover/40 transition-colors"
                data-testid="add-import-source-btn"
              >
                <Plus size={14} />
                <Trans>Add Source</Trans>
              </button>
            </div>
          )}
      </OverlayPopover>

      {setupDialogShowing && selectedProvider?.auth && (
        <selectedProvider.auth.SetupDialog
          onClose={handleSetupDialogClosed}
          onSaved={handleSetupDialogSaved}
          initialError={setupDialogError}
          prefill={setupDialogPrefill}
          notice={setupDialogNotice}
        />
      )}
    </div>
  );
}
