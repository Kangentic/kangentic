/**
 * Picking lines in the Changes panel diff to comment on: a click on a line
 * number picks that line, a drag or a shift-click picks a range. Both sides
 * of a split diff pick on their own side. In the inline view a removed line is
 * drawn in a view zone of the new side's editor, with no number of its own, so
 * a click in that zone's gutter is mapped to the old line it shows.
 *
 * Monaco selects a whole line on a line-number click. That selection is put
 * back to a caret once the gesture ends, so the pick's tint is the only mark.
 */

import type { Monaco, MonacoDiffEditor } from '@monaco-editor/react';
import type { editor as MonacoEditorNamespace, IDisposable } from 'monaco-editor';
import type { LinePick, PickSide } from '../../../../../shared/changes-pick-diff';

/** The class Monaco gives the gutter of an inline diff's removed-lines zone. */
const DELETED_ZONE_MARGIN_CLASS = 'inline-deleted-margin-view-zone';
/** The class of that zone's code, whose rows are `.view-line` children. */
const DELETED_ZONE_CONTENT_CLASS = 'line-delete';

/** A pick as it is being made: the line the gesture started on stays its anchor. */
export interface ActivePick extends LinePick {
  anchor: number;
  /** For an old-side pick in the inline view: the zone's gutter node, which the tint and the field anchor to. */
  zoneMargin: HTMLElement | null;
  /** The first old line that zone shows, so a picked line finds its row. */
  zoneFirstLine: number | null;
}

export interface LinePickHandlers {
  isEnabled(): boolean;
  current(): ActivePick | null;
  onPick(pick: ActivePick): void;
  /** The pointer went up: the field takes focus. */
  onPickEnd(): void;
}

interface Hit {
  side: PickSide;
  line: number;
  zoneMargin: HTMLElement | null;
  zoneFirstLine: number | null;
}

function lineChangeZoneAfter(change: MonacoEditorNamespace.ILineChange): number {
  // A pure removal sits after the line it follows; a replacement above its first new line.
  return change.modifiedEndLineNumber === 0 ? change.modifiedStartLineNumber : change.modifiedStartLineNumber - 1;
}

/** The old line a point in an inline removed-lines zone shows, or null outside one. */
function deletedLineAt(
  diffEditor: MonacoDiffEditor,
  lineHeight: number,
  afterLineNumber: number,
  element: Element | null,
  clientY: number,
): Hit | null {
  // Monaco's own lightbulb in that gutter opens its copy menu; it is not a pick.
  if (element?.closest('.lightbulb-glyph')) return null;
  const zoneMargin = element?.closest(`.${DELETED_ZONE_MARGIN_CLASS}`);
  if (!(zoneMargin instanceof HTMLElement)) return null;
  const change = (diffEditor.getLineChanges() ?? []).find((candidate) => candidate.originalEndLineNumber > 0
    && lineChangeZoneAfter(candidate) === afterLineNumber);
  if (!change) return null;
  const count = change.originalEndLineNumber - change.originalStartLineNumber + 1;
  const offset = Math.floor((clientY - zoneMargin.getBoundingClientRect().top) / lineHeight);
  const index = Math.min(Math.max(offset, 0), count - 1);
  return { side: 'original', line: change.originalStartLineNumber + index, zoneMargin, zoneFirstLine: change.originalStartLineNumber };
}

function hitAt(
  diffEditor: MonacoDiffEditor,
  monacoInstance: Monaco,
  side: PickSide,
  target: MonacoEditorNamespace.IMouseTarget | null,
  clientX: number,
  clientY: number,
  lineHeight: number,
): Hit | null {
  if (!target) return null;
  const types = monacoInstance.editor.MouseTargetType;
  if (target.type === types.GUTTER_LINE_NUMBERS && target.position) {
    return { side, line: target.position.lineNumber, zoneMargin: null, zoneFirstLine: null };
  }
  if (side === 'modified' && target.type === types.GUTTER_VIEW_ZONE) {
    const element = target.element ?? document.elementFromPoint(clientX, clientY);
    // The type check above is against the runtime enum, which TypeScript does not narrow on.
    const zoneTarget = target as MonacoEditorNamespace.IMouseTargetViewZone;
    return deletedLineAt(diffEditor, lineHeight, zoneTarget.detail.afterLineNumber, element, clientY);
  }
  return null;
}

function pickBetween(anchor: number, hit: Hit): ActivePick {
  return {
    side: hit.side,
    start: Math.min(anchor, hit.line),
    end: Math.max(anchor, hit.line),
    anchor,
    zoneMargin: hit.zoneMargin,
    zoneFirstLine: hit.zoneFirstLine,
  };
}

/** Listen for picks on both sides of a diff editor. Disposed with the editor. */
export function attachLinePick(diffEditor: MonacoDiffEditor, monacoInstance: Monaco, handlers: LinePickHandlers): IDisposable {
  const disposables: IDisposable[] = [];
  let endGesture: (() => void) | null = null;
  const lineHeightOption = monacoInstance.editor.EditorOption.lineHeight;

  const listen = (codeEditor: MonacoEditorNamespace.ICodeEditor, side: PickSide) => {
    disposables.push(codeEditor.onMouseDown((event) => {
      if (!handlers.isEnabled() || !event.event.leftButton) return;
      const lineHeight = codeEditor.getOption(lineHeightOption);
      const hit = hitAt(diffEditor, monacoInstance, side, event.target, event.event.browserEvent.clientX, event.event.browserEvent.clientY, lineHeight);
      if (!hit) return;
      const current = handlers.current();
      const anchor = event.event.shiftKey && current && current.side === hit.side ? current.anchor : hit.line;
      handlers.onPick(pickBetween(anchor, hit));
      endGesture?.();

      const handleMove = (moveEvent: PointerEvent) => {
        const moveTarget = codeEditor.getTargetAtClientPoint(moveEvent.clientX, moveEvent.clientY);
        const moved = hitAt(diffEditor, monacoInstance, side, moveTarget, moveEvent.clientX, moveEvent.clientY, lineHeight);
        // A drag stays on the side, and in the zone, it started in.
        if (!moved || moved.side !== hit.side || moved.zoneMargin !== hit.zoneMargin) return;
        handlers.onPick(pickBetween(anchor, moved));
      };
      const finish = () => {
        window.removeEventListener('pointermove', handleMove, true);
        window.removeEventListener('pointerup', finish, true);
        endGesture = null;
        // Monaco selected the clicked lines; the pick's tint is the mark instead.
        const position = codeEditor.getPosition();
        if (position) codeEditor.setSelection(new monacoInstance.Selection(position.lineNumber, 1, position.lineNumber, 1));
        handlers.onPickEnd();
      };
      window.addEventListener('pointermove', handleMove, true);
      window.addEventListener('pointerup', finish, true);
      endGesture = () => {
        window.removeEventListener('pointermove', handleMove, true);
        window.removeEventListener('pointerup', finish, true);
        endGesture = null;
      };
    }));
  };
  listen(diffEditor.getOriginalEditor(), 'original');
  listen(diffEditor.getModifiedEditor(), 'modified');

  return {
    dispose: () => {
      endGesture?.();
      for (const disposable of disposables) disposable.dispose();
    },
  };
}

/** The code rows of the removed-lines zone whose gutter is `zoneMargin`. */
export function deletedZoneRows(zoneMargin: HTMLElement): HTMLElement[] {
  const container = zoneMargin.closest('.monaco-editor');
  if (!container) return [];
  const top = zoneMargin.style.top;
  for (const content of container.querySelectorAll<HTMLElement>(`.${DELETED_ZONE_CONTENT_CLASS}`)) {
    if (content.style.top !== top) continue;
    return [...content.querySelectorAll<HTMLElement>('.view-line')]
      .sort((first, second) => parseFloat(first.style.top) - parseFloat(second.style.top));
  }
  return [];
}

/** The class a picked removed row carries in the inline view. */
export const PICKED_DELETED_ROW_CLASS = 'line-pick-deleted';

/** The class a picked removed row's margin mark carries in the inline view. */
export const PICKED_DELETED_MARGIN_CLASS = 'line-pick-deleted-margin';
