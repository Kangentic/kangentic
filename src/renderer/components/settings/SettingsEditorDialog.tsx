import { useCallback, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { BaseDialog, DialogFooterActions } from '../dialogs/BaseDialog';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { maximizedDialogLayout, MaximizeToggleButton } from '../dialogs/dialog-maximize';
import { useKeybinding } from '../../hooks/useKeybinding';

/**
 * The larger editor behind a settings card's Expand: a copy of the text, centered on the window
 * over its own backdrop, the New Backlog Task dialog's size. Save writes the copy, Cancel throws it
 * away, and a close gesture while it differs asks first. `z-[60]`, as every dialog a Settings tab
 * opens is, over the Settings drawer.
 */
export function SettingsEditorDialog({ title, icon, discardMessage, dirty, onSave, onClose, testId, children }: {
  /** Translated. */
  title: string;
  icon: ReactNode;
  /** Translated: what the discard confirm says it throws away. */
  discardMessage: string;
  /** Whether the copy differs from what is stored. */
  dirty: boolean;
  /** Writes the copy. The dialog closes itself after. */
  onSave: () => void;
  onClose: () => void;
  /** The stem: the dialog is `<testId>-dialog`. */
  testId: string;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const [isMaximized, setMaximized] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const toggleMaximized = useCallback(() => setMaximized((current) => !current), []);
  const saveAndClose = (): void => {
    onSave();
    onClose();
  };
  const handleCloseAttempt = useCallback(() => {
    if (confirmDiscard) return false;
    if (dirty) {
      setConfirmDiscard(true);
      return false;
    }
    return true;
  }, [confirmDiscard, dirty]);

  useKeybinding('panel.maximize', toggleMaximized, { capture: true, stopPropagation: true, preventDefault: true });
  useKeybinding('panel.close', () => { if (handleCloseAttempt()) onClose(); }, { capture: true, stopPropagation: true, preventDefault: true });

  const { dialogClassName, backdropPositionClass, backdropClassName, contentRadiusClass } =
    maximizedDialogLayout(isMaximized, 'w-[840px] max-w-[90vw] h-[80vh]');

  // Portaled to the body: the Settings drawer animates in with a transform, which
  // makes it the containing block of every `fixed` descendant, so rendered in
  // place this dialog was laid out inside the 720px drawer instead of centered
  // on the window. `data-settings-layer` tells the drawer a dialog of its own is
  // open, so the drawer leaves Escape to it.
  return createPortal(
    <div data-settings-layer>
      <BaseDialog
        onClose={onClose}
        onCloseRequest={handleCloseAttempt}
        onHeaderDoubleClick={toggleMaximized}
        title={title}
        icon={icon}
        headerRight={<MaximizeToggleButton isMaximized={isMaximized} onToggle={toggleMaximized} />}
        className={dialogClassName}
        backdropPositionClass={backdropPositionClass}
        backdropClassName={backdropClassName}
        contentRadiusClass={contentRadiusClass}
        zIndex="z-[60]"
        bodyClassName="flex min-h-0 flex-1 flex-col"
        testId={`${testId}-dialog`}
        // Opened over the Settings panel, so it is the topmost overlay and takes Ctrl+S.
        save={{ onSave: saveAndClose }}
        footer={
          <DialogFooterActions
            onCancel={onClose}
            onConfirm={saveAndClose}
            confirmLabel={t`Save`}
            cancelTestId={`${testId}-dialog-cancel`}
            confirmTestId={`${testId}-dialog-save`}
          />
        }
      >
        {children}
      </BaseDialog>
      {confirmDiscard && (
        <ConfirmDialog
          title={t`Discard unsaved changes?`}
          variant="warning"
          confirmLabel={t`Discard`}
          cancelLabel={t`Keep editing`}
          message={discardMessage}
          onConfirm={() => { setConfirmDiscard(false); onClose(); }}
          onCancel={() => setConfirmDiscard(false)}
        />
      )}
    </div>,
    document.body,
  );
}
