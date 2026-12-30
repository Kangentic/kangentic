import { useEffect, useRef, useState } from 'react';
import { CopyPlus, FolderTree, Info, SquareKanban } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { boardNameOf, boardNameTakenMessage, boardWithName, FIRST_BOARD_NAME } from '../../../../shared/board/project-boards';
import type { ProjectBoardSummary } from '../../../../shared/types';
import { translateText } from '../../../i18n/translate';
import { BaseDialog } from '../../dialogs/BaseDialog';

/** What is being made. A board names the project it goes to, and a copy the board it comes from. */
export type SidebarNameSubject =
  | { kind: 'group' }
  | { kind: 'board'; projectId: string }
  | { kind: 'duplicate'; projectId: string; sourceBoardId: string };

export interface SidebarNameDialogProps {
  subject: SidebarNameSubject;
  /** The project's boards today. Empty for a group. */
  boards: readonly ProjectBoardSummary[];
  /** Resolves false when it could not be made, which leaves the dialog and the typed name in place. */
  onCreate: (name: string) => Promise<boolean>;
  onClose: () => void;
}

/**
 * The one dialog that names a new board, a copy of a board and a new group
 * (#1075, D18-F, D20-B, D21-C).
 */
export function SidebarNameDialog({ subject, boards, onCreate, onClose }: SidebarNameDialogProps) {
  const { t } = useLingui();
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const trimmed = name.trim();
  const isGroup = subject.kind === 'group';
  const takenBy = isGroup || creating || trimmed === '' ? undefined : boardWithName(boards, trimmed);
  const canCreate = trimmed !== '' && !takenBy && !creating;

  const create = async () => {
    if (!canCreate) return;
    setCreating(true);
    if (await onCreate(trimmed)) onClose();
    else setCreating(false);
  };

  const header = {
    group: { title: t`New group`, Icon: FolderTree },
    board: { title: t`New board`, Icon: SquareKanban },
    duplicate: { title: t`Duplicate board`, Icon: CopyPlus },
  }[subject.kind];

  return (
    <BaseDialog
      title={header.title}
      icon={<header.Icon size={16} className="text-fg-muted" />}
      onClose={onClose}
      save={{ onSave: () => { void create(); }, disabled: !canCreate }}
      testId="sidebar-name-dialog"
    >
      <div className="space-y-3">
        <input
          ref={inputRef}
          type="text"
          value={name}
          maxLength={60}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void create();
          }}
          placeholder={isGroup ? t`Group name` : t`Board name`}
          aria-label={isGroup ? t`Group name` : t`Board name`}
          className="w-full px-3 py-2 bg-surface-control border border-edge-input rounded text-sm text-fg-tertiary
            placeholder-fg-muted focus:outline-none focus:border-accent"
          data-testid="sidebar-name-input"
        />

        {takenBy ? (
          <p className="text-sm text-warning" data-testid="sidebar-name-error">
            {translateText(boardNameTakenMessage(boardNameOf(takenBy)))}
          </p>
        ) : (
          <NameDialogNote subject={subject} boards={boards} />
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            data-testid="sidebar-name-cancel"
            className="px-3 py-1.5 text-sm text-fg-muted hover:text-fg rounded hover:bg-surface-hover"
          >
            <Trans>Cancel</Trans>
          </button>
          <button
            type="button"
            onClick={() => { void create(); }}
            disabled={!canCreate}
            className="px-3 py-1.5 text-sm rounded bg-accent text-accent-on
              disabled:opacity-40 disabled:pointer-events-none"
            data-testid="sidebar-name-confirm"
          >
            <Trans>Create</Trans>
          </button>
        </div>
      </div>
    </BaseDialog>
  );
}

/** What the new board starts from, and the name a first board nobody named is about to take. */
function NameDialogNote({ subject, boards }: Pick<SidebarNameDialogProps, 'subject' | 'boards'>) {
  if (subject.kind === 'group') return null;
  const firstBoardName = FIRST_BOARD_NAME;

  if (subject.kind === 'board') {
    if (boards.length !== 1 || boards[0].name !== null) return null;
    return <DialogNote><Trans>Your current board will be called {firstBoardName}.</Trans></DialogNote>;
  }

  const sourceName = boards.find((board) => board.id === subject.sourceBoardId)?.name ?? null;
  if (sourceName !== null) return <DialogNote><Trans>Copies the columns from {sourceName}.</Trans></DialogNote>;
  return (
    <DialogNote twoLines>
      <Trans>Copies the columns from your current board,<br />which will be called {firstBoardName}.</Trans>
    </DialogNote>
  );
}

function DialogNote({ twoLines = false, children }: { twoLines?: boolean; children: React.ReactNode }) {
  return (
    <div
      className={`flex gap-2 px-3 py-2 rounded bg-surface/60 border border-edge/50 ${twoLines ? 'items-start' : 'items-center'}`}
      data-testid="sidebar-name-note"
    >
      <Info size={14} className={`flex-shrink-0 text-fg-faint ${twoLines ? 'mt-[3px]' : ''}`} />
      <span className="text-sm text-fg-muted">{children}</span>
    </div>
  );
}
