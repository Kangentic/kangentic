import { Trans } from '@lingui/react/macro';

/** Add board's label in the panel's two add menus. It names the project the board goes to. */
export function AddBoardLabel({ projectName }: { projectName: string | null }) {
  if (projectName === null) return <Trans>Add board</Trans>;
  return <Trans>Add board to <span className="font-semibold text-fg">{projectName}</span></Trans>;
}
