import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { Monaco, MonacoDiffEditor } from '@monaco-editor/react';
import type { editor as MonacoEditorNamespace, IDisposable } from 'monaco-editor';
import { buildPickDiff, pickLabel } from '../../../../../shared/changes-pick-diff';
import { attachLinePick, deletedZoneRows, PICKED_DELETED_MARGIN_CLASS, PICKED_DELETED_ROW_CLASS, type ActivePick } from './line-pick';
import { LineCommentField } from './LineCommentField';

/** What a host does with a comment: resolves true once it went (sent or held). */
export interface LineCommentsHandler {
  onSend: (picked: { lines: string; diff: string }, comment: string) => Promise<boolean>;
}

/** Below this pane width the field spans the pane; above it, it starts at the code. */
const DOCKED_PANE_WIDTH_PX = 420;
const FIELD_INSET_PX = 6;
const FIELD_MAX_WIDTH_PX = 440;
/** The one-row field's height, used to keep it inside the pane. */
const FIELD_HEIGHT_PX = 40;

interface UseLineCommentsOptions {
  handler: LineCommentsHandler | null;
  diffEditorRef: RefObject<MonacoDiffEditor | null>;
  areaRef: RefObject<HTMLDivElement | null>;
  /** Changes when another file or revision shows; a pick never survives it. */
  contentIdentity: string;
  /**
   * The two sides shown. A refresh of the same file (an agent writing it while
   * the user types) keeps a numbered pick and its unsent text. A pick in the
   * inline view's removed rows goes, since Monaco rebuilds those rows.
   */
  originalText: string;
  modifiedText: string;
}

interface PickState {
  pick: ActivePick;
  contentIdentity: string;
  originalText: string;
  modifiedText: string;
}

/**
 * Picking diff lines and the message field under them, for DiffViewer. The
 * pick lives here, the tint is a decoration on the picked side's editor (or a
 * class on the inline view's removed rows), and the field is placed under the
 * last picked line and follows the editor's scroll.
 */
export function useLineComments({ handler, diffEditorRef, areaRef, contentIdentity, originalText, modifiedText }: UseLineCommentsOptions) {
  const [pickState, setPickState] = useState<PickState | null>(null);
  const enabled = handler !== null;
  // Another file, another revision, or comments turned off: the pick goes.
  const pick = pickState
    && enabled
    && pickState.contentIdentity === contentIdentity
    && (pickState.pick.zoneMargin === null || (pickState.originalText === originalText && pickState.modifiedText === modifiedText))
    ? pickState.pick
    : null;
  const shownRef = useRef({ contentIdentity, originalText, modifiedText });
  const [focusToken, setFocusToken] = useState(0);
  // While the pointer is down the field waits, so it never covers the lines a drag reaches for.
  const [picking, setPicking] = useState(false);
  const [fieldStyle, setFieldStyle] = useState<CSSProperties | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  // Goes up when a diff lands: a refresh swaps the models, which drops the tint's decoration.
  const [diffTick, setDiffTick] = useState(0);
  const pickRef = useRef<ActivePick | null>(null);
  const lineHeightOptionRef = useRef<number | null>(null);
  const handlerRef = useRef(handler);
  const attachedRef = useRef<IDisposable | null>(null);
  const decorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(null);
  const taggedRowsRef = useRef<HTMLElement[]>([]);
  useLayoutEffect(() => {
    pickRef.current = pick;
    handlerRef.current = handler;
    shownRef.current = { contentIdentity, originalText, modifiedText };
  });

  const clearPick = useCallback(() => setPickState(null), []);

  // The editor the last attach wired, kept so a Fast Refresh, which re-runs the
  // effects below without remounting the editor, can wire it again.
  const mountedRef = useRef<{ diffEditor: MonacoDiffEditor; monacoInstance: Monaco } | null>(null);

  /** Wire both sides of a newly mounted diff editor. Called from DiffViewer's onMount. */
  const attach = useCallback((diffEditor: MonacoDiffEditor, monacoInstance: Monaco) => {
    attachedRef.current?.dispose();
    mountedRef.current = { diffEditor, monacoInstance };
    // A drag cut short by the old editor going away never sends its pointer-up here.
    setPicking(false);
    lineHeightOptionRef.current = monacoInstance.editor.EditorOption.lineHeight;
    const pickDisposable = attachLinePick(diffEditor, monacoInstance, {
      isEnabled: () => handlerRef.current !== null,
      current: () => pickRef.current,
      onPick: (next) => {
        setPicking(true);
        setPickState({ pick: next, ...shownRef.current });
      },
      onPickEnd: () => {
        setPicking(false);
        setFocusToken((token) => token + 1);
      },
    });
    // Only a pick has a field or a tint to place, so a scroll with none re-renders nothing.
    const bump = () => {
      if (pickRef.current) setLayoutTick((tick) => tick + 1);
    };
    const listeners = [diffEditor.getOriginalEditor(), diffEditor.getModifiedEditor()].flatMap((codeEditor) => [
      codeEditor.onDidScrollChange(bump),
      codeEditor.onDidLayoutChange(bump),
    ]);
    listeners.push(diffEditor.onDidUpdateDiff(() => {
      if (pickRef.current) setDiffTick((tick) => tick + 1);
    }));
    attachedRef.current = {
      dispose: () => {
        pickDisposable.dispose();
        for (const listener of listeners) listener.dispose();
      },
    };
  }, []);

  useEffect(() => {
    // After a Fast Refresh this cleanup has run and the editor is still mounted, so wire it again.
    const mounted = mountedRef.current;
    if (!attachedRef.current && mounted) attach(mounted.diffEditor, mounted.monacoInstance);
    return () => {
      attachedRef.current?.dispose();
      attachedRef.current = null;
    };
  }, [attach]);

  // The tint.
  useEffect(() => {
    const diffEditor = diffEditorRef.current;
    if (!pick || !diffEditor) return undefined;
    // The cleanup takes the tint away: before the next pick's, on unmount, and on a Fast Refresh.
    const clearTint = () => {
      decorationsRef.current?.clear();
      decorationsRef.current = null;
      for (const row of taggedRowsRef.current) row.classList.remove(PICKED_DELETED_ROW_CLASS, PICKED_DELETED_MARGIN_CLASS);
      taggedRowsRef.current = [];
    };
    if (pick.zoneMargin && pick.zoneFirstLine !== null) {
      const first = pick.start - pick.zoneFirstLine;
      const last = pick.end - pick.zoneFirstLine;
      const rows = deletedZoneRows(pick.zoneMargin).slice(first, last + 1);
      for (const row of rows) row.classList.add(PICKED_DELETED_ROW_CLASS);
      const marks = [...pick.zoneMargin.querySelectorAll<HTMLElement>('.delete-sign')].slice(first, last + 1);
      for (const mark of marks) mark.classList.add(PICKED_DELETED_MARGIN_CLASS);
      taggedRowsRef.current = [...rows, ...marks];
      return clearTint;
    }
    const codeEditor = pick.side === 'original' ? diffEditor.getOriginalEditor() : diffEditor.getModifiedEditor();
    decorationsRef.current = codeEditor.createDecorationsCollection([{
      range: { startLineNumber: pick.start, startColumn: 1, endLineNumber: pick.end, endColumn: 1 },
      options: { isWholeLine: true, className: 'line-pick-line', lineNumberClassName: 'line-pick-number' },
    }]);
    return clearTint;
  }, [pick, diffTick, diffEditorRef]);

  // Where the field sits: under the last picked line, above the first when the
  // pane has no room below, kept inside the pane.
  useLayoutEffect(() => {
    const diffEditor = diffEditorRef.current;
    const area = areaRef.current;
    if (!pick || !diffEditor || !area) {
      setFieldStyle(null);
      return;
    }
    const areaRect = area.getBoundingClientRect();
    const codeEditor = pick.side === 'original' && !pick.zoneMargin ? diffEditor.getOriginalEditor() : diffEditor.getModifiedEditor();
    const editorNode = codeEditor.getDomNode();
    if (!editorNode) return;
    const editorRect = editorNode.getBoundingClientRect();
    const lineHeightOption = lineHeightOptionRef.current;
    if (lineHeightOption === null) return;
    const lineHeight = codeEditor.getOption(lineHeightOption) as number;
    let pickTop: number;
    let pickBottom: number;
    if (pick.zoneMargin && pick.zoneFirstLine !== null) {
      const zoneTop = pick.zoneMargin.getBoundingClientRect().top - areaRect.top;
      pickTop = zoneTop + (pick.start - pick.zoneFirstLine) * lineHeight;
      pickBottom = zoneTop + (pick.end - pick.zoneFirstLine + 1) * lineHeight;
    } else {
      const startPosition = codeEditor.getScrolledVisiblePosition({ lineNumber: pick.start, column: 1 });
      const endPosition = codeEditor.getScrolledVisiblePosition({ lineNumber: pick.end, column: 1 });
      const editorTop = editorRect.top - areaRect.top;
      pickTop = editorTop + (startPosition?.top ?? 0);
      pickBottom = editorTop + (endPosition?.top ?? 0) + (endPosition?.height ?? lineHeight);
    }
    const roomBelow = areaRect.height - pickBottom - FIELD_INSET_PX;
    // Above the first line it grows upward from there, so a wrapped field never covers the pick.
    const placement: CSSProperties = roomBelow >= FIELD_HEIGHT_PX
      ? { top: pickBottom + 2 }
      : { bottom: Math.min(areaRect.height - FIELD_HEIGHT_PX - FIELD_INSET_PX, areaRect.height - pickTop + 2) };
    if (areaRect.width < DOCKED_PANE_WIDTH_PX) {
      setFieldStyle({ ...placement, left: FIELD_INSET_PX, right: FIELD_INSET_PX });
      return;
    }
    const contentLeft = editorRect.left - areaRect.left + codeEditor.getLayoutInfo().contentLeft;
    const left = Math.min(contentLeft, areaRect.width - FIELD_MAX_WIDTH_PX - FIELD_INSET_PX);
    setFieldStyle({ ...placement, left: Math.max(FIELD_INSET_PX, left), width: Math.min(FIELD_MAX_WIDTH_PX, areaRect.width - 2 * FIELD_INSET_PX) });
  }, [pick, layoutTick, diffEditorRef, areaRef]);

  const send = useCallback(async (comment: string) => {
    const diffEditor = diffEditorRef.current;
    const current = pickRef.current;
    const active = handlerRef.current;
    const model = diffEditor?.getModel();
    if (!diffEditor || !current || !active || !model) return false;
    const diff = buildPickDiff(model.original.getValue(), model.modified.getValue(), diffEditor.getLineChanges() ?? [], current);
    const went = await active.onSend({ lines: pickLabel(current), diff }, comment);
    // Clear only the pick this comment was about: the user may have picked other lines while it went.
    if (went) setPickState((state) => (state?.pick === current ? null : state));
    return went;
  }, [diffEditorRef]);

  const field = handler && pick && fieldStyle && !picking ? (
    <LineCommentField style={fieldStyle} onSend={send} onClose={clearPick} focusToken={focusToken} />
  ) : null;

  return { attach, field, enabled };
}
