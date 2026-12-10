import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import type { DiffEditorProps, DiffOnMount, Monaco, MonacoDiffEditor } from '@monaco-editor/react';
import type { editor as MonacoEditorNamespace } from 'monaco-editor';
import { LoaderCircle, Columns2, Rows2, FileCode, ChevronUp, ChevronDown, Eye, ImageOff } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { translateText } from '../../../../i18n/translate';
import { FILE_STATUS_CONFIG } from './file-status';
import { DiffViewOptionsMenu, diffToolbarButtonClass as toolbarButtonClass } from './DiffViewOptionsMenu';
import { MarkdownRenderer, type MarkdownDocumentOptions } from '../../../MarkdownRenderer';
import { loadDocumentPlugins } from '../../../../utils/markdown-document-plugins';
import { anchorElementIds } from '../../../../utils/markdown-repo-link';
import { colorizeFencedCode } from './markdown-preview-highlight';
import { shownTheme, useConfigStore } from '../../../../stores/config-store';
import { useKeybinding } from '../../../../hooks/useKeybinding';
import { Tooltip } from '../../../Tooltip';
import { formatRelativeTime } from '../../../../lib/datetime';
import type { GitBlameLine, GitDiffStatus } from '../../../../../shared/types';
import {
  clampDiffScrollTop,
  getSavedDiffScroll,
  makeDiffScrollKey,
  resolveDiffScrollAction,
  saveDiffScroll,
} from '../../../../utils/diff-scroll-memory';
import { copyDiffSelection } from '../../../../utils/diff-clipboard';
import { monoFontFamily } from '../../../../utils/mono-font-family';
import { reportRendererFailure } from '../../../../utils/renderer-failure';
import { registerDiffViewerSnapshotReader } from '../../../../monaco-error-funnel';
import { readAttachedViewModel, type DisposableViewModel } from '../../../../monaco-diff-view-model';
import { monacoThemeForTheme, selectDiffAlgorithmOptions } from './diff-render-options';
import { snapshotDiffViewer } from './diff-viewer-snapshot';
import { ImageDiffView } from './ImageDiffView';
import { useLineComments, type LineCommentsHandler } from './useLineComments';
import {
  diffScopeKey,
  fetchDocumentImage,
  imageCompareState,
  type DiffContentScope,
  type DiffImageContent,
  type ImageCompareMode,
} from './diff-content';
import { imageKindForPath } from '../../../../../shared/git/image-preview';

interface DiffViewerProps {
  original: string;
  modified: string;
  language: string;
  /** Prepared image sides for a raster image or an SVG (see diff-content.ts), null for every other file. */
  image: DiffImageContent | null;
  filePath: string;
  /** Path the displayed `original`/`modified` were fetched for, or null before
   *  the first content arrives. When it does not equal `filePath`, the props
   *  belong to a previously selected file (the stale-content switch window). */
  contentFilePath: string | null;
  /** Task-scoped key under which this file's scroll position is remembered. */
  scrollKey: string;
  status: GitDiffStatus;
  viewMode: 'split' | 'inline';
  onViewModeChange: (mode: 'split' | 'inline') => void;
  binary: boolean;
  /** Whether the containing task window is focused (gates the change-nav keys). */
  isFocused?: boolean;
  /** Called when next/prev-change reaches a file boundary, so the panel rolls
   *  into the adjacent file. */
  onCrossFile?: (direction: 'next' | 'prev') => void;
  /** When set, jump to this file's first/last change once its diff loads (used
   *  when the panel just rolled into this file from an adjacent one). */
  pendingChangeFocus?: 'first' | 'last' | null;
  /** Called once the pending change-focus has been applied, so the panel clears it. */
  onPendingChangeFocusConsumed?: () => void;
  /** Worktree directory, used to fetch this file's blame. */
  worktreePath?: string;
  /** Project directory, the fallback base when there is no worktree. */
  projectPath: string;
  /**
   * Whether blame can be shown for the currently displayed diff. Blame always
   * reflects the file's CURRENT (working-tree) content and line numbers, so it
   * only lines up when `modified` is that same current content - true for the
   * Uncommitted detail, false while browsing a historical commit (whose
   * content and line numbers may not match the file's current state).
   * Defaults to true.
   */
  blameEligible?: boolean;
  /**
   * Whether Monaco's boot phase shows a spinner in the editor area. Defaults to
   * true (the in-app panel). The per-file pop-out passes false: its host shows
   * ONE full-body spinner until content arrives, and a second spinner centered
   * in the editor area (below the toolbar) would visibly shift ~20px right
   * before the diff paints - the indicator hides once instead, and Monaco boots
   * against the plain editor background.
   */
  showEditorBootSpinner?: boolean;
  /**
   * What this diff is read against. The markdown preview reads the images a
   * file names at this same revision. Absent, a relative image shows its alt
   * text.
   */
  contentScope?: DiffContentScope;
  /**
   * The files a link in the markdown preview can open. Absent, a link to
   * another repo file is inert.
   */
  linkedFiles?: DiffLinkedFiles;
  /**
   * Goes up each time the host finishes animating the pane's width. Absent for
   * a host that never animates it.
   */
  paneSettleCount?: number;
  /**
   * Comments on picked lines, sent to the task's agent. Null where there is no
   * agent to send to (a Command Terminal, a task in Done): line numbers then
   * pick nothing.
   */
  lineComments?: LineCommentsHandler | null;
}

/** How the markdown preview's links reach the host's file list. */
export interface DiffLinkedFiles {
  /** Whether the host lists this repo path, so `open` can show it. */
  isListed: (path: string) => boolean;
  /** Show a listed file. */
  open: (path: string) => void;
}

/**
 * The width at or below which Monaco renders a side-by-side diff inline (its
 * `renderSideBySideInlineBreakpoint`, default 900). Set explicitly because
 * `rearmSideBySide` moves it by one pixel and back.
 */
const DIFF_INLINE_BREAKPOINT_PX = 900;

/** Last scroll position observed while the displayed content matched its file,
 *  tagged with the memory key it belongs to so a fast A->B->C switch never
 *  commits one file's scroll under another file's key. */
interface TrackedScroll {
  key: string;
  scrollTop: number;
  scrollLeft: number;
}

/** The text and language the diff editor's two models hold, and whose file it is. */
interface DiffEditorContent {
  original: string;
  modified: string;
  language: string;
  /** makeDiffScrollKey(scrollKey, contentFilePath), or null before any content arrived. */
  contentKey: string | null;
}

interface MountContentDiffEditorProps extends Omit<DiffEditorProps, 'original' | 'modified' | 'language' | 'onMount'> {
  content: DiffEditorContent;
  onMount: (diffEditor: MonacoDiffEditor, monacoInstance: Monaco, mountContent: DiffEditorContent) => void;
}

/**
 * @monaco-editor/react's DiffEditor, handed only the content it builds its two
 * models from at creation. The library applies every later `original`,
 * `modified` and `language` change itself, by flushing the live models, which
 * is the path DiffViewer's detached content swap replaces (Sentry DESKTOP-19).
 * Holding those props at their mount values keeps the library out of it: no
 * second flush after each swap, and no second diff recompute. Content that
 * arrives while monaco is still loading reaches onMount as the difference
 * between `mountContent` and the current content, and DiffViewer swaps it in
 * there.
 */
function MountContentDiffEditor({ content, onMount, ...diffEditorProps }: MountContentDiffEditorProps) {
  const [mountContent] = useState(content);
  const handleMount: DiffOnMount = useCallback(
    (diffEditor, monacoInstance) => onMount(diffEditor, monacoInstance, mountContent),
    [onMount, mountContent],
  );
  return (
    <DiffEditor
      {...diffEditorProps}
      original={mountContent.original}
      modified={mountContent.modified}
      language={mountContent.language}
      onMount={handleMount}
    />
  );
}

/**
 * The tokenizer of one side of a diff, read through the text model's `tokenization` part, which
 * monaco's public typings leave out. The inline diff draws its deleted lines from the ORIGINAL
 * text's tokens when it builds them, and rebuilds them on a token change only while its own check
 * for a finished tokenizer flips. That check reads the state on the token event, and the tokenizer
 * reports itself finished just after its last one, so a block built early could stay uncoloured
 * for good, or until something else rebuilt it (task #1079, the web demo's poster gate). The
 * modified side's lines colour in as the background pass reaches them. `null` when a field is
 * missing, and the caller then leaves the timing to monaco.
 */
interface ModelTokenization {
  /** Tokenize synchronously up to and including this line. */
  tokenizeUntil(lineNumber: number): void;
  /** Whether every line has tokens: monaco's background state, 2 for completed. */
  isComplete(): boolean;
  /** A token change on the model: the language's tokenizer arriving, or a background pass. */
  onDidChangeTokens(listener: () => void): { dispose(): void } | null;
}

const BACKGROUND_TOKENIZATION_COMPLETED = 2;

function readModelTokenization(model: MonacoEditorNamespace.ITextModel | null): ModelTokenization | null {
  if (model === null) return null;
  const tokenizationPart: unknown = Reflect.get(model, 'tokenization');
  if (typeof tokenizationPart !== 'object' || tokenizationPart === null) return null;
  const forceTokenization: unknown = Reflect.get(tokenizationPart, 'forceTokenization');
  const onDidChangeTokens: unknown = Reflect.get(model, 'onDidChangeTokens');
  if (typeof forceTokenization !== 'function' || typeof onDidChangeTokens !== 'function') return null;
  return {
    tokenizeUntil: (lineNumber) => {
      forceTokenization.call(tokenizationPart, lineNumber);
    },
    isComplete: () => Reflect.get(tokenizationPart, 'backgroundTokenizationState') === BACKGROUND_TOKENIZATION_COMPLETED,
    onDidChangeTokens: (listener) => {
      const subscription: unknown = onDidChangeTokens(listener);
      if (typeof subscription !== 'object' || subscription === null) return null;
      const dispose: unknown = Reflect.get(subscription, 'dispose');
      if (typeof dispose !== 'function') return null;
      return { dispose: () => { dispose.call(subscription); } };
    },
  };
}

/**
 * The most lines either side of a diff may have for the diff to tokenize it up front, so its
 * deleted lines and its first screen are coloured when they are drawn. The pass runs in one
 * synchronous task on the renderer thread, so a longer file keeps monaco's own background pass
 * instead and may draw its deleted lines plain at first. The web demo's Changes scenes need the
 * up-front path, so the limit sits above the largest side their diffs carry (demo/README.md).
 */
const UPFRONT_TOKENIZE_LINE_LIMIT = 1000;

/** How long `laid-out` waits for a language's tokenizer to arrive before it stops waiting. */
const TOKENIZER_WAIT_MS = 2000;

/**
 * The longest a file's first layout stays undrawn (veilFirstLayout) before the editor shows what
 * it has. A file whose diff or tokenizer is slower than this draws its steps, as every file did
 * before the veil.
 */
const FIRST_LAYOUT_VEIL_MS = 200;

/** One side of a diff that is tokenized up front, with its model's tokenizer. */
interface UpfrontTokenizedSide {
  model: MonacoEditorNamespace.ITextModel;
  tokenization: ModelTokenization;
}

/** One side's tokenizer when that side is short enough and in a language to tokenize up front. */
function readUpfrontTokenization(model: MonacoEditorNamespace.ITextModel | null): UpfrontTokenizedSide | null {
  if (model === null || model.getLanguageId() === 'plaintext' || model.getLineCount() > UPFRONT_TOKENIZE_LINE_LIMIT) return null;
  const tokenization = readModelTokenization(model);
  return tokenization === null ? null : { model, tokenization };
}

export function DiffViewer({
  original,
  modified,
  language,
  image,
  filePath,
  contentFilePath,
  scrollKey,
  status,
  viewMode,
  onViewModeChange,
  binary,
  isFocused = false,
  onCrossFile,
  pendingChangeFocus = null,
  onPendingChangeFocusConsumed,
  worktreePath,
  projectPath,
  blameEligible = true,
  showEditorBootSpinner = true,
  contentScope,
  linkedFiles,
  paneSettleCount,
  lineComments = null,
}: DiffViewerProps) {
  // The SHOWN theme, so a Theme tab hover preview re-skins the diff pane with the rest
  // of the app instead of leaving it on the committed theme for the hover's duration.
  const theme = useConfigStore(shownTheme);
  const monacoTheme = monacoThemeForTheme(theme);
  const { t } = useLingui();
  const statusConfig = FILE_STATUS_CONFIG[status];

  // Markdown files can flip from the Monaco diff to a rendered preview of their
  // NEW content. `language` is the server-derived signal (diff-service maps
  // .md/.mdx/.markdown -> 'markdown'); a binary-flagged file is excluded because
  // it has no renderable text and its content pane shows the binary placeholder,
  // not the preview. An SVG gets the same toggle, previewing both sides as
  // images (an SVG is text, so git does not flag it binary). The diff shows by
  // default and the toggle resets per file (see below), so every file opens on
  // its diff. The extension decides image-ness, not `language`: `.svg` and
  // `.xml` both map to 'xml'.
  const imageKind = imageKindForPath(filePath);
  const isMarkdown = language === 'markdown' && !binary;
  const isPreviewableSvg = imageKind === 'svg' && !binary;
  const [showPreview, setShowPreview] = useState(false);
  const previewActive = (isMarkdown || isPreviewableSvg) && showPreview;
  const previewToggleLabel = isMarkdown
    ? (previewActive ? t`Show diff` : t`Preview rendered markdown`)
    : (previewActive ? t`Show text diff` : t`Preview image`);
  // The one preview that is neither the diff editor nor the image view.
  const markdownPreviewActive = isMarkdown && showPreview;

  // The image view replaces the text diff for a raster image (no text form at
  // all), for an SVG `.gitattributes` marks binary (no text diff to show), and
  // for an SVG while previewing.
  const imageViewActive = imageKind === 'raster' || (imageKind === 'svg' && (binary || previewActive));
  // Every state that unmounts the Monaco DiffEditor. One flag feeds every
  // consequence of that (ref cleanup, scroll re-arm, the copy key, the
  // diff-only toolbar controls) so a new state cannot miss one.
  const diffEditorHidden = binary || previewActive || imageViewActive;
  // Not reset per file: stepping through a branch of screenshots keeps the
  // chosen comparison. Never persisted, the way GitHub opens on 2-up each time.
  const [imageCompareMode, setImageCompareMode] = useState<ImageCompareMode>('side-by-side');
  // Decoding happens while fetching (diff-content.ts), so whether both sides
  // are real images is known here, and imageCompareState is the same rule the
  // view draws by, so the toolbar always agrees with it.
  //
  // Decided from the image's own sides, never from `status`: while the next
  // file loads, `image` is still the previous file's, and pairing it with the
  // new file's status flipped the toggle ahead of the content. Read from the
  // sides alone, it keeps the previous file's answer until the new content
  // arrives, then changes once, together with the view.
  const showImageLayoutToggle = imageViewActive
    && image !== null
    && imageCompareState(image, imageCompareMode).showsLayoutToggle;

  // Blame gutter: off by default, toggled per file (reset below on file switch).
  const [blameOn, setBlameOn] = useState(false);
  const blameDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(null);
  const blameUnavailable = binary || imageKind === 'raster' || status === 'D' || !blameEligible;

  // Reset the preview toggle and blame whenever the selected file changes, so
  // each file opens on its diff - like changeIndexRef / pendingRevealRef,
  // which also reset per file. DiffViewer is never re-keyed per file (Monaco
  // stays mounted), so the reset is manual. Adjust state during render
  // (React's supported reset-on-prop-change pattern, with the previous path
  // held in state rather than a ref, which render may not read) rather than
  // in an effect, so switching files never paints a frame of the previous
  // file's preview or blame.
  //
  // The one exception is a link followed from the markdown preview: it names
  // the file it opens (`linkTargetPath`), and that file lands on its preview,
  // the way a link on GitHub lands on the rendered page. A tree click or a
  // roll-in still opens the diff.
  const [linkTargetPath, setLinkTargetPath] = useState<string | null>(null);
  const [previousFilePath, setPreviousFilePath] = useState(filePath);
  if (previousFilePath !== filePath) {
    setPreviousFilePath(filePath);
    setShowPreview(linkTargetPath === filePath);
    setLinkTargetPath(null);
    setBlameOn(false);
  }

  // Turn blame back off when it becomes unavailable (a binary/deleted file, or
  // browsing a historical commit), so re-entering an eligible file or scope
  // starts from the "off by default" state rather than a stale "on". The same
  // render-time adjustment as the file-change reset above.
  if (blameUnavailable && blameOn) setBlameOn(false);

  // The markdown preview renders the file as a document (MarkdownRenderer's
  // document variant). Its rehype pipeline is a lazy chunk; start loading it
  // when a markdown file is selected, so the eye toggle renders at once.
  useEffect(() => {
    // report-ok: this only starts the lazy chunk early. MarkdownRenderer's useDocumentPlugins
    // asks for it again when the preview renders, and a failed load is handled there.
    if (isMarkdown) void loadDocumentPlugins().catch(() => {});
  }, [isMarkdown]);

  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  // Scrolls the preview pane alone. scrollIntoView would also scroll every
  // scrollable ancestor (the task window, the panel), which a link should not.
  // A target is an id or, as READMEs often write it, `<a name="...">`.
  const scrollToAnchor = useCallback((anchor: string) => {
    const container = previewScrollRef.current;
    if (!container) return;
    for (const candidate of anchorElementIds(anchor)) {
      const escaped = CSS.escape(candidate);
      const target = container.querySelector(`[id="${escaped}"], [name="${escaped}"]`);
      if (!target) continue;
      container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top;
      return;
    }
  }, []);

  // An anchor a followed link names (`README.de.md#install`), applied once the
  // linked file's preview has rendered. A ref, not state: nothing renders from
  // it, and the effect below only reads and clears it.
  const pendingLinkAnchorRef = useRef<{ path: string; anchor: string } | null>(null);

  const isFileListed = useCallback((path: string) => linkedFiles?.isListed(path) ?? false, [linkedFiles]);
  const openFile = useCallback((path: string, anchor: string | null) => {
    if (!linkedFiles) return;
    pendingLinkAnchorRef.current = anchor === null ? null : { path, anchor };
    setLinkTargetPath(path);
    linkedFiles.open(path);
  }, [linkedFiles]);

  // Images a markdown file names, read at the revision its preview shows: the
  // old side for a deleted file, the new side for every other status. Cached
  // per scope, file, side and text, so a re-render never re-reads them and a
  // live edit to the file reads them again. A read that found nothing is not
  // kept, so the next edit finds an image an agent has written since. Closing
  // the preview drops the cache and the data URLs it holds.
  const scopeKey = contentScope ? diffScopeKey(contentScope) : null;
  const imageSide: 'original' | 'modified' = status === 'D' ? 'original' : 'modified';
  const previewText = status === 'D' ? original : modified;
  const imageCacheRef = useRef<{ key: string; text: string; entries: Map<string, Promise<string | null>> } | null>(null);
  const contentScopeRef = useRef(contentScope);
  useLayoutEffect(() => {
    contentScopeRef.current = contentScope;
  });
  const loadImage = useCallback((path: string): Promise<string | null> => {
    const scope = contentScopeRef.current;
    if (!scope || scopeKey === null) return Promise.resolve(null);
    const cacheKey = `${scopeKey}\n${filePath}\n${imageSide}`;
    let cache = imageCacheRef.current;
    if (cache === null || cache.key !== cacheKey || cache.text !== previewText) {
      cache = { key: cacheKey, text: previewText, entries: new Map() };
      imageCacheRef.current = cache;
    }
    const entries = cache.entries;
    const cached = entries.get(path);
    if (cached) return cached;
    // The read is an IPC call and then this renderer's own work on the answer (the bytes
    // into a data URL). Main's wrap reports a handler's rejection and the reporter drops
    // that one, so what is sent is a failure of the renderer's half. The preview shows the
    // image's alt text either way. `useRepoImage` reports a rejection too, but this catch
    // answers null first, so its own never sees one from this host.
    const read = fetchDocumentImage(scope, path, imageSide).catch((error: unknown) => {
      reportRendererFailure('markdown', 'image_load', error);
      return null;
    });
    entries.set(path, read);
    void read.then((url) => {
      if (url === null && entries.get(path) === read) entries.delete(path);
    });
    return read;
  }, [scopeKey, filePath, imageSide, previewText]);
  useEffect(() => {
    if (!markdownPreviewActive) imageCacheRef.current = null;
  }, [markdownPreviewActive]);

  const highlight = useCallback(
    (code: string, fence: string) => colorizeFencedCode(code, fence, monacoTheme),
    [monacoTheme],
  );

  // Read once per mount: nothing sets `--font-mono` after the stylesheet (and the web demo's boot)
  // has, and reading a computed style on every render is a style recalculation.
  const editorFontFamily = useMemo(() => monoFontFamily(), []);

  const documentOptions = useMemo<MarkdownDocumentOptions>(() => ({
    baseFilePath: filePath,
    colorScheme: monacoTheme === 'vs' ? 'light' : 'dark',
    isFileListed,
    openFile,
    scrollToAnchor,
    loadImage,
    highlight,
  }), [filePath, monacoTheme, isFileListed, openFile, scrollToAnchor, loadImage, highlight]);

  // Land a followed link's anchor once the linked file's own content shows.
  // Whatever happens first, the anchor is spent: a file that opened on its
  // diff, or a link whose file never came, must not scroll a later preview.
  useEffect(() => {
    const pending = pendingLinkAnchorRef.current;
    if (pending === null || contentFilePath !== filePath) return;
    pendingLinkAnchorRef.current = null;
    if (pending.path === filePath && markdownPreviewActive) scrollToAnchor(pending.anchor);
  }, [filePath, contentFilePath, markdownPreviewActive, scrollToAnchor]);

  // Fetch blame when toggled on. The result is stored with the key it was
  // fetched for and `blame` is derived from it, so a switch of file or scope,
  // or toggling blame off, reads as "no blame" at once without an effect
  // having to clear anything; `cancelled` still stops a slow fetch from
  // landing after the effect has re-run for a newer key.
  const blameKey = JSON.stringify([worktreePath, projectPath, filePath]);
  const [fetchedBlame, setFetchedBlame] = useState<{ key: string; lines: GitBlameLine[] } | null>(null);
  const blame = blameOn && !blameUnavailable && fetchedBlame?.key === blameKey ? fetchedBlame.lines : null;
  useEffect(() => {
    if (!blameOn || blameUnavailable) return;
    let cancelled = false;
    window.electronAPI.git.blame({ worktreePath, projectPath, filePath })
      .then((result) => {
        if (!cancelled) setFetchedBlame({ key: blameKey, lines: result.lines });
      })
      .catch(() => {
        // report-ok: main's IPC wrap reports a handler's rejection, and the diff shows no blame.
        if (!cancelled) setFetchedBlame({ key: blameKey, lines: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [blameOn, blameUnavailable, worktreePath, projectPath, filePath, blameKey]);

  // Diff-rendering preferences are single global config keys (the View options
  // menu and the Changes settings tab read and write the same keys), so the
  // choices stick across every diff, all mount points, and restarts - exactly
  // like the split/inline view mode. The menu owns the WRITES (see
  // DiffViewOptionsMenu); these reads are the ones monaco itself needs.
  const ignoreWhitespace = useConfigStore((state) => state.config.diffIgnoreWhitespace);
  const collapseUnchanged = useConfigStore((state) => state.config.diffCollapseUnchanged);
  const wrapLines = useConfigStore((state) => state.config.diffWrapLines);
  const inlineWhenNarrow = useConfigStore((state) => state.config.diffUseInlineWhenNarrow);

  const diffEditorRef = useRef<MonacoDiffEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const editorAreaRef = useRef<HTMLDivElement | null>(null);
  const lineCommentPick = useLineComments({
    handler: lineComments,
    diffEditorRef,
    areaRef: editorAreaRef,
    contentIdentity: `${filePath}\n${contentScope ? diffScopeKey(contentScope) : ''}`,
    originalText: original,
    modifiedText: modified,
  });
  const attachLineCommentPick = lineCommentPick.attach;

  // Live diff-rendering options derived from the global config. ignoreTrimWhitespace
  // is a diff-COMPUTATION option, so it applies when the diff loads. The diff
  // algorithm defaults to 'advanced' (Monaco's modern word-level diff) but drops to
  // the cheaper 'legacy' line diff with a bounded computation time for a large diff
  // (see selectDiffAlgorithmOptions) so a huge file resolves faster instead of
  // paying for the full word-level diff. hideUnchangedRegions is a VIEW-fold option
  // handled separately (see applyCollapseFold): Monaco only folds on a
  // false->true transition, so passing it as a construction option that
  // @monaco-editor/react re-applies on every render never folds a diff that loads
  // while collapse is already on.
  const diffRenderOptions = {
    ignoreTrimWhitespace: ignoreWhitespace,
    ...selectDiffAlgorithmOptions(original.length, modified.length),
  };

  const collapseUnchangedRef = useRef(collapseUnchanged);

  // Mirror nav props into refs so the stable navigateChange callback and the
  // once-subscribed onDidUpdateDiff listener always read the latest values.
  const onCrossFileRef = useRef(onCrossFile);
  const pendingChangeFocusRef = useRef(pendingChangeFocus);
  const onPendingChangeFocusConsumedRef = useRef(onPendingChangeFocusConsumed);
  // Read only by the error-funnel snapshot reader (registered below).
  const viewModeRef = useRef(viewMode);
  const languageRef = useRef(language);
  // Written on commit, in a layout effect, never during render (which the
  // compiler rules forbid). The ordering the listeners need still holds. New
  // content reaches the editor in the content-swap layout effect further
  // down, and a component's layout effects run in declaration order. The swap
  // fires onDidUpdateDiff and scroll events synchronously, so these are
  // current by then.
  useLayoutEffect(() => {
    collapseUnchangedRef.current = collapseUnchanged;
    onCrossFileRef.current = onCrossFile;
    pendingChangeFocusRef.current = pendingChangeFocus;
    onPendingChangeFocusConsumedRef.current = onPendingChangeFocusConsumed;
    viewModeRef.current = viewMode;
    languageRef.current = language;
  });

  // Mirror the derived blame (null whenever the toggle is off or blame is
  // unavailable) into a ref so the once-subscribed onDidUpdateDiff listener
  // (below) always reads the latest value. Written on commit, in a layout
  // effect that runs ahead of the passive effect below; never during render.
  const blameRef = useRef(blame);
  useLayoutEffect(() => {
    blameRef.current = blame;
  });

  // Apply (or clear) the blame gutter as `before`-content decorations on the
  // modified editor: a fixed-width column at the start of each line reading
  // "<shortHash>  <author>", with the full hash/author/date on hover. Re-run
  // on every diff update (a content swap rewrites the models, which clears
  // their decorations) and whenever blame data or the toggle changes.
  const applyBlameDecorations = useCallback(() => {
    const diffEditor = diffEditorRef.current;
    const monacoInstance = monacoRef.current;
    if (diffEditor === null || monacoInstance === null) return;
    const modifiedEditor = diffEditor.getModifiedEditor();
    const blameLines = blameRef.current;
    if (!blameLines) {
      blameDecorationsRef.current?.clear();
      return;
    }
    const lineCount = modifiedEditor.getModel()?.getLineCount() ?? 0;
    const decorations: MonacoEditorNamespace.IModelDeltaDecoration[] = blameLines
      .filter((line) => line.line >= 1 && line.line <= lineCount)
      .map((line) => ({
        range: new monacoInstance.Range(line.line, 1, line.line, 1),
        options: {
          // Monaco does not render a decoration on a collapsed (zero-width)
          // range unless this is set - and every blame decoration targets a
          // single point (the start of the line), so the range is collapsed.
          showIfCollapsed: true,
          before: {
            content: `${line.shortHash}  ${line.author}`.slice(0, 32),
            inlineClassName: 'blame-gutter-annotation',
          },
          hoverMessage: {
            value: line.date
              ? `\`${line.shortHash}\` ${line.author} · ${formatRelativeTime(line.date)}`
              : `\`${line.shortHash}\` ${line.author}`,
          },
        },
      }));
    if (blameDecorationsRef.current) {
      blameDecorationsRef.current.set(decorations);
    } else {
      blameDecorationsRef.current = modifiedEditor.createDecorationsCollection(decorations);
    }
  }, []);

  useEffect(() => {
    applyBlameDecorations();
  }, [blame, applyBlameDecorations]);

  // Apply (or clear) the unchanged-region fold on the live editor. Monaco folds
  // only on a false->true transition of hideUnchangedRegions, so a diff that
  // (re)loads while collapse is already enabled is NOT folded by simply having
  // the option on. Force the transition: disable now, then re-enable on a LATER
  // task (setTimeout, not the same frame) so the editor fully processes the
  // disable before the enable - empirically a same-frame toggle does not fold.
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True only while the timer's enable call runs. The timer ref is already
  // null by then, and a scroll that call mirrors onto the original editor
  // reaches monaco's error funnel synchronously, so the error-funnel snapshot
  // reads this to tell "inside the fold re-enable" apart from "pending".
  const foldReenableInProgressRef = useRef(false);
  // The unchanged-region reveals a same-file refresh carries over (lines the
  // reader opened with "show more"). Monaco keeps them on the diff view model
  // (`modelState` in its view state), the content swap builds a new view
  // model, and a new one only has regions once its diff lands, so they go
  // back once the fold is in place. Before the content swap they were lost
  // too. A flush wipes the decorations monaco tracks them by, and the
  // unfolded result was then refolded.
  const pendingRegionStateRef = useRef<{ modelState: unknown } | null>(null);
  // Whether the diff on screen has finished laying out: its diff has landed, the unchanged-region
  // fold, when on, is in place, the deleted lines are drawn with their colours, and the first
  // position is applied against them. Each of those lands a task or more after the diff and
  // changes what the diff shows, so anything that waits for the diff to look the way it will stay
  // (the web demo's Changes scenes, which report ready on it: demo/README.md, The poster gate)
  // reads this, stamped on the editor area as `data-diff-state`. It covers each content's first
  // layout: a content swap sets it back to pending, and a recompute of the same content (a
  // whitespace toggle) settles again behind a stamp that stays laid-out.
  const [diffLaidOut, setDiffLaidOut] = useState(false);
  // The settle in flight (markDiffLaidOut), cancelled by a content swap, a newer settle or unmount.
  const settleRef = useRef<{ dispose(): void } | null>(null);
  // The position the file was just given (consumePendingReveal), applied again once its deleted
  // lines are drawn. An added file's original is one empty line, drawn as a deleted line above
  // line 1: a reveal that ran before monaco drew it kept line 1 at the top and scrolled past it,
  // one that ran after showed it, and which came first changed from one open to the next. Dropped
  // when the user scrolls, clicks or types in the editor, or moves to a change, first.
  // A content swap drops it, since it belongs to the content it was applied to.
  const appliedRevealRef = useRef<{ apply: () => void } | null>(null);
  const cancelSettle = useCallback(() => {
    settleRef.current?.dispose();
    settleRef.current = null;
  }, []);
  // A file's first layout is not drawn until it is final. Between the content swap and the settle
  // monaco draws the incoming file three ways, a frame or more each: empty, then unfolded from
  // line 1 with no diff, then folded at a position the settle is about to change. In a maximized
  // window that is a screen of the wrong lines on every file click
  // (tests/ui/diff-file-switch-no-flash.spec.ts records the frames). So the editor is veiled
  // (`data-diff-veil` in index.css) from a file switch's swap, and from its own mount, until the
  // settle has applied the position, or FIRST_LAYOUT_VEIL_MS when that comes first. A same-file
  // refresh is never veiled: it keeps the reader's place, and blanking the pane on every fs.watch
  // push would be the worse flash.
  // The veil is an attribute written on the DOM, not state. Lifting it has to land in the task
  // that applies the position, ahead of the frame the stamp waits for, and a state update is
  // free to commit a frame later. The div renders with it on, so a mount is covered before
  // monaco exists, and React never writes the attribute again because the prop never changes.
  // `timed-out` is the cap lifting it, which the spec above reads to tell a layout that was
  // drawn once from one too slow to hide.
  const veilTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unveilFirstLayout = useCallback(() => {
    if (veilTimerRef.current !== null) clearTimeout(veilTimerRef.current);
    veilTimerRef.current = null;
    const container = editorContainerRef.current;
    if (container?.getAttribute('data-diff-veil') === 'on') container.setAttribute('data-diff-veil', 'off');
  }, []);
  const veilFirstLayout = useCallback(() => {
    if (veilTimerRef.current !== null) clearTimeout(veilTimerRef.current);
    editorContainerRef.current?.setAttribute('data-diff-veil', 'on');
    veilTimerRef.current = setTimeout(() => {
      veilTimerRef.current = null;
      editorContainerRef.current?.setAttribute('data-diff-veil', 'timed-out');
    }, FIRST_LAYOUT_VEIL_MS);
  }, []);
  useEffect(() => {
    // Fast Refresh runs the cleanup below and then this again, so a veil still on gets its cap
    // back. At the first mount there is no editor yet, and handleEditorMount starts the cap.
    if (diffEditorRef.current !== null && editorContainerRef.current?.getAttribute('data-diff-veil') === 'on') {
      veilFirstLayout();
    }
    return () => {
      if (veilTimerRef.current !== null) clearTimeout(veilTimerRef.current);
      veilTimerRef.current = null;
    };
  }, [veilFirstLayout]);
  const markDiffLaidOut = useCallback(() => {
    const diffEditor = diffEditorRef.current;
    if (diffEditor === null || diffEditor.getLineChanges() === null) return;
    cancelSettle();
    const originalEditor = diffEditor.getOriginalEditor();
    const originalSide = readUpfrontTokenization(originalEditor.getModel());
    const modifiedSide = readUpfrontTokenization(diffEditor.getModifiedEditor().getModel());
    let disposed = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frame: number | null = null;
    let tokenSubscription: { dispose(): void } | null = null;
    const stopWaiting = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      tokenSubscription?.dispose();
      tokenSubscription = null;
    };
    settleRef.current = {
      dispose: () => {
        disposed = true;
        stopWaiting();
      },
    };
    const finish = () => {
      if (finished || disposed) return;
      finished = true;
      stopWaiting();
      modifiedSide?.tokenization.tokenizeUntil(modifiedSide.model.getLineCount());
      // Any view zone change makes monaco realign the diff on its next task, which rebuilds the
      // deleted-line blocks from the tokens they have now (diffEditorViewZones.js,
      // invalidateAlignmentsState). An empty zone added and removed is that change.
      originalEditor.changeViewZones((accessor) => {
        accessor.removeZone(accessor.addZone({ afterLineNumber: 0, heightInPx: 0, domNode: document.createElement('div') }));
      });
      // Queued after monaco's realign, so the blocks are in when the position goes on again, and
      // stamped a frame later, after the render monaco queued for the new tokens and position.
      timer = setTimeout(() => {
        timer = null;
        if (disposed || diffEditorRef.current !== diffEditor) return;
        const reveal = appliedRevealRef.current;
        appliedRevealRef.current = null;
        reveal?.apply();
        // The fold and the position are in, so the next frame is the one to draw.
        unveilFirstLayout();
        frame = requestAnimationFrame(() => {
          frame = null;
          if (disposed || diffEditorRef.current !== diffEditor) return;
          settleRef.current = null;
          setDiffLaidOut(true);
        });
      }, 0);
    };
    if (originalSide === null) {
      finish();
      return;
    }
    const { tokenization } = originalSide;
    const lineCount = originalSide.model.getLineCount();
    let tokenizing = false;
    const tokenizeAll = () => {
      if (tokenizing) return;
      tokenizing = true;
      try {
        tokenization.tokenizeUntil(lineCount);
      } finally {
        tokenizing = false;
      }
      if (tokenization.isComplete()) finish();
    };
    tokenizeAll();
    if (finished) return;
    // The language's tokenizer has not loaded yet: monaco loads each grammar on first use and
    // resets the model's tokens when it arrives, which is a token change.
    tokenSubscription = tokenization.onDidChangeTokens(tokenizeAll);
    timer = setTimeout(() => {
      timer = null;
      finish();
    }, TOKENIZER_WAIT_MS);
  }, [cancelSettle, unveilFirstLayout]);
  // Fast Refresh runs this cleanup and then the setup again, which would cancel a settle in flight
  // and leave the stamp pending until the next content swap. The setup starts that settle over. An
  // unmount runs no setup.
  const settleInterruptedRef = useRef(false);
  const interruptSettle = useCallback(() => {
    settleInterruptedRef.current = settleRef.current !== null;
    cancelSettle();
  }, [cancelSettle]);
  useEffect(() => {
    if (settleInterruptedRef.current) {
      settleInterruptedRef.current = false;
      markDiffLaidOut();
    }
    return interruptSettle;
  }, [interruptSettle, markDiffLaidOut]);
  const restorePendingRegionState = useCallback((diffEditor: MonacoDiffEditor) => {
    const pending = pendingRegionStateRef.current;
    if (pending === null) return;
    pendingRegionStateRef.current = null;
    const viewState = diffEditor.saveViewState();
    if (viewState === null) return;
    diffEditor.restoreViewState({ ...viewState, modelState: pending.modelState });
  }, []);
  const applyCollapseFold = useCallback(() => {
    const diffEditor = diffEditorRef.current;
    if (diffEditor === null) return;
    if (collapseTimerRef.current !== null) clearTimeout(collapseTimerRef.current);
    // Collapse off: ensure regions are shown.
    if (!collapseUnchangedRef.current) {
      pendingRegionStateRef.current = null;
      diffEditor.updateOptions({ hideUnchangedRegions: { enabled: false } });
      markDiffLaidOut();
      return;
    }
    // Collapse on. If the diff is ALREADY folded (e.g. a recompute from toggling
    // whitespace preserved the fold), do nothing: re-running the disable->enable
    // transition would visibly unfold then refold the regions - the flash. Only
    // force the transition when NOT folded (a fresh file loaded with the option
    // already on, which Monaco does not fold on its own).
    const modifiedDom = diffEditor.getModifiedEditor().getDomNode();
    const diffRoot = modifiedDom ? modifiedDom.closest('.monaco-diff-editor') : null;
    // Scope the fold-state probe to THIS editor's root. Falling back to a
    // document-wide query would read another co-mounted DiffViewer's fold
    // widgets (two task windows open on Changes), wrongly skipping the fold
    // here. When the root is unknown, treat as not-folded and apply the
    // transition rather than skip it.
    const alreadyFolded = diffRoot ? diffRoot.querySelectorAll('.diff-hidden-lines').length > 0 : false;
    if (alreadyFolded) {
      restorePendingRegionState(diffEditor);
      markDiffLaidOut();
      return;
    }
    diffEditor.updateOptions({ hideUnchangedRegions: { enabled: false } });
    collapseTimerRef.current = setTimeout(() => {
      collapseTimerRef.current = null;
      const liveEditor = diffEditorRef.current;
      if (collapseUnchangedRef.current && liveEditor !== null) {
        foldReenableInProgressRef.current = true;
        try {
          liveEditor.updateOptions({ hideUnchangedRegions: { enabled: true } });
        } finally {
          foldReenableInProgressRef.current = false;
        }
        restorePendingRegionState(liveEditor);
      }
      markDiffLaidOut();
    }, 0);
  }, [restorePendingRegionState, markDiffLaidOut]);

  // Index of the change region the next/prev navigation last revealed, reset on
  // file change so navigation restarts from the top of each new file.
  const changeIndexRef = useRef(-1);

  // Reveal the change at `index`. Pure-deletion hunks have
  // modifiedStartLineNumber 0; clamp to line 1.
  const revealChangeLine = useCallback((lineNumber: number, smooth: boolean) => {
    const modifiedEditor = diffEditorRef.current?.getModifiedEditor();
    if (!modifiedEditor) return;
    const scrollType = smooth
      ? monacoRef.current?.editor.ScrollType.Smooth
      : monacoRef.current?.editor.ScrollType.Immediate;
    // A change the reader navigates to replaces the first position, so the settle must not put
    // that position back over it (a toolbar or shortcut press never reaches the editor's container).
    appliedRevealRef.current = null;
    modifiedEditor.revealLineInCenter(Math.max(1, lineNumber), scrollType);
    modifiedEditor.setPosition({ lineNumber: Math.max(1, lineNumber), column: 1 });
  }, []);

  // Reveal the next or previous changed region. At a file's first/last change,
  // roll into the adjacent file via onCrossFile (the panel selects it and asks us
  // to land on its first/last change). changeIndexRef === -1 means "nothing
  // focused yet" (file just opened): next -> first change, prev -> last change.
  const navigateChange = useCallback((direction: 'next' | 'prev') => {
    const diffEditor = diffEditorRef.current;
    const lineChanges = diffEditor?.getLineChanges() ?? null;
    if (diffEditor === null || lineChanges === null || lineChanges.length === 0) {
      onCrossFileRef.current?.(direction); // no diff/changes here: roll on
      return;
    }
    const lastIndex = lineChanges.length - 1;
    const current = changeIndexRef.current;
    let nextIndex: number;
    if (direction === 'next') {
      if (current === -1) nextIndex = 0;
      else if (current >= lastIndex) { onCrossFileRef.current?.('next'); return; }
      else nextIndex = current + 1;
    } else {
      if (current === -1) nextIndex = lastIndex;
      else if (current <= 0) { onCrossFileRef.current?.('prev'); return; }
      else nextIndex = current - 1;
    }
    changeIndexRef.current = nextIndex;
    revealChangeLine(lineChanges[nextIndex].modifiedStartLineNumber, true);
  }, [revealChangeLine]);

  // Jump to this file's first or last change (used when rolling in from an
  // adjacent file). Returns false if the diff has no changes yet.
  const navigateToChange = useCallback((which: 'first' | 'last'): boolean => {
    const lineChanges = diffEditorRef.current?.getLineChanges() ?? null;
    if (!lineChanges || lineChanges.length === 0) return false;
    const index = which === 'first' ? 0 : lineChanges.length - 1;
    changeIndexRef.current = index;
    revealChangeLine(lineChanges[index].modifiedStartLineNumber, false);
    return true;
  }, [revealChangeLine]);

  // Refs the once-subscribed Monaco event handlers read for the current file's
  // values, even for scroll events the editor fires synchronously while new
  // content goes in. Written in a layout effect declared ahead of the
  // content swap below, so they are current when it runs; see the nav refs
  // above.
  const scrollMemoryKey = makeDiffScrollKey(scrollKey, filePath);
  const scrollMemoryKeyRef = useRef(scrollMemoryKey);
  const contentMatches = contentFilePath !== null && contentFilePath === filePath && !diffEditorHidden;
  const contentMatchesRef = useRef(contentMatches);
  const contentKey = contentFilePath === null ? null : makeDiffScrollKey(scrollKey, contentFilePath);
  const displayedContentRef = useRef<DiffEditorContent>({ original, modified, language, contentKey });
  useLayoutEffect(() => {
    scrollMemoryKeyRef.current = scrollMemoryKey;
    contentMatchesRef.current = contentMatches;
    displayedContentRef.current = { original, modified, language, contentKey };
  });

  const lastScrollRef = useRef<TrackedScroll | null>(null);
  // Memory key still awaiting its initial positioning; null once consumed.
  const pendingRevealRef = useRef<string | null>(scrollMemoryKey);

  // What the mounted editor's models hold, seeded in handleEditorMount and
  // advanced by every swap. Tagged with the editor so a remount (leaving a
  // preview) never compares against the previous editor's text.
  const appliedContentRef = useRef<(DiffEditorContent & { editor: MonacoDiffEditor }) | null>(null);
  // The diff view model attached to the mounted editor, which the next swap
  // disposes: adopted from the library in handleEditorMount and replaced by
  // every swap. The last one goes with its editor, which is not this
  // component's job (disposeViewModelWithEditor in monaco-diff-view-model.ts).
  // So after a teardown this names a disposed one until the next editor's
  // handleEditorMount replaces it, and no swap runs in between: the swap acts
  // only on the editor appliedContentRef is tagged with, which that same
  // handler sets.
  const ownedViewModelRef = useRef<DisposableViewModel | null>(null);
  // True only while the swap below detaches and reattaches the models. The
  // editor's scroll and diff events in that window describe a model-less or
  // freshly built editor, never the reader's position or a real diff.
  const contentSwapInProgressRef = useRef(false);

  // Put new content into the mounted editor DETACHED (Sentry DESKTOP-19).
  //
  // Flushing new text into the live models (`setValue`, which is how
  // @monaco-editor/react applies `original` and `modified`) runs the model's
  // tokenization before any view model hears of it, and fires
  // onDidChangeTokens for the attached views' visible lines (monaco 0.57
  // textModel.js `_emitContentChangedEvent`, tokenizerSyntaxTokenBackend.js
  // `refreshAllVisibleLineTokens`). Inline, the diff editor's view zones
  // re-run on that event against the stale diff, the modified editor shrinks
  // and clamps, "update scroll original" mirrors the clamp, and the original
  // editor, still laid out for the OLD text, walks lines past the new text's
  // end: "Illegal value for lineNumber". tests/ui/monaco-error-funnel.spec.ts
  // reproduces it.
  //
  // Detaching first means no view exists while the models flush, so nothing
  // is laid out for the old text and no token event reaches a view.
  // Reattaching builds both view models fresh for the new text. The library
  // never sees the change: MountContentDiffEditor holds its content props at
  // their mount values. This runs from a layout effect for every change while
  // the editor is mounted, and from handleEditorMount for content that
  // arrived while monaco was still loading.
  //
  // This does not reopen the disposal problem described where the DiffEditor
  // renders: the library creates both text models, the swap creates and
  // disposes none, and unmount disposes the same two in the library's order.
  //
  // The swap does replace the diff VIEW model, and disposes the outgoing one
  // itself (Sentry DESKTOP-22). A view model computes its diff in an async autorun that awaits
  // the worker, checks its own cancellation token, and then normalizes the
  // reply against the models' current text (monaco 0.57
  // diffEditorViewModel.js:209-221). A reply for the old text that lands after
  // the flush asks for lines the shorter new text lacks, and the autorun
  // rejects with "Illegal value for lineNumber". Only a cancelled token stops
  // it, and monaco never cancels the token of a view model it built itself.
  // `setModel({ original, modified })` keeps a reference to it that it never
  // releases, so before this every swap left one alive on the shared models,
  // recomputing after each later swap. So the swap disposes the outgoing view
  // model once it is detached and before the flush, and attaches a fresh one
  // from createViewModel. The first swap disposes the view model the library
  // attached at mount, which handleEditorMount adopts.
  // tests/ui/diff-swap-stale-view-model.spec.ts reproduces both.
  //
  // Reattaching also resets both editors to the top and drops the alignment
  // zones until the new diff lands. A file switch is positioned by the
  // pending reveal as before. A same-file refresh (the panel refetches the
  // open file on every fs.watch push) keeps the reader's place. The pixel
  // position is saved and re-armed for the restore once the diff lands, and
  // the view state goes back right away. It anchors each editor on its first
  // visible LINE, because a pixel offset on the zone-less layout shows lines
  // further down by the height of every deleted block above (measured: line
  // 660 instead of 600 below a 60-line block, for the whole diff compute).
  // The region reveals in that view state wait for the new diff (see
  // pendingRegionStateRef).
  const swapDiffContent = useCallback(() => {
    const diffEditor = diffEditorRef.current;
    const monacoInstance = monacoRef.current;
    const applied = appliedContentRef.current;
    if (diffEditor === null || monacoInstance === null || applied === null || applied.editor !== diffEditor) return;
    const next = displayedContentRef.current;
    // A file switch swaps even when the incoming text matches the outgoing
    // text (two added empty files). The reattach is what resets monaco's
    // side-by-side latch and gives the incoming file a diff result of its own
    // for the pending reveal.
    const fileChanged = applied.contentKey !== next.contentKey;
    const originalChanged = applied.original !== next.original;
    const modifiedChanged = applied.modified !== next.modified;
    if (!fileChanged && !originalChanged && !modifiedChanged && applied.language === next.language) return;
    const models = diffEditor.getModel();
    if (models === null) return;
    // Read from the refs, not the render scope: this callback is created once.
    const memoryKey = scrollMemoryKeyRef.current;
    const displayedContentMatches = contentMatchesRef.current;
    const modifiedEditor = diffEditor.getModifiedEditor();
    let keptViewState: MonacoEditorNamespace.IDiffEditorViewState | null = null;
    if (fileChanged) {
      // A file switch. Usually armed already by the per-file effect one commit
      // earlier, but a cached revisit changes the selection and the content in
      // one commit, and then this runs before that effect. Arming here keeps
      // the reattach's scroll events from being recorded under the incoming
      // key, so the outgoing file's position is still saved.
      if (displayedContentMatches) pendingRevealRef.current = memoryKey;
      // Region reveals still waiting from a refresh belong to the outgoing file.
      pendingRegionStateRef.current = null;
      // The incoming file is drawn once, laid out (see veilFirstLayout).
      veilFirstLayout();
    } else if (displayedContentMatches && pendingRevealRef.current !== memoryKey) {
      saveDiffScroll(memoryKey, { scrollTop: modifiedEditor.getScrollTop(), scrollLeft: modifiedEditor.getScrollLeft() });
      pendingRevealRef.current = memoryKey;
      keptViewState = diffEditor.saveViewState();
    }
    contentSwapInProgressRef.current = true;
    cancelSettle();
    appliedRevealRef.current = null;
    setDiffLaidOut(false);
    try {
      diffEditor.setModel(null);
      // Detached now, so the outgoing view model can go before the flush.
      ownedViewModelRef.current?.dispose();
      ownedViewModelRef.current = null;
      // A refresh usually changes the modified side alone, so the original
      // keeps its text and its tokens.
      if (originalChanged) models.original.setValue(next.original);
      if (modifiedChanged) models.modified.setValue(next.modified);
      monacoInstance.editor.setModelLanguage(models.original, next.language);
      monacoInstance.editor.setModelLanguage(models.modified, next.language);
      const viewModel = diffEditor.createViewModel(models);
      ownedViewModelRef.current = viewModel;
      diffEditor.setModel(viewModel);
    } finally {
      contentSwapInProgressRef.current = false;
    }
    appliedContentRef.current = { ...next, editor: diffEditor };
    if (keptViewState !== null) {
      diffEditor.restoreViewState(keptViewState);
      pendingRegionStateRef.current = { modelState: keptViewState.modelState };
    }
  }, [cancelSettle, veilFirstLayout]);

  // Every change while the editor is mounted. Declared after the ref mirror
  // above, so the swap reads this commit's content.
  useLayoutEffect(() => {
    swapDiffContent();
  }, [original, modified, language, contentKey, swapDiffContent]);

  // Applies the saved-scroll restore or first-change reveal for the pending
  // key, once the editor exists and the displayed content matches the file.
  // `allowRevealFromLineChanges` gates reading getLineChanges(): true only from
  // onDidUpdateDiff / onMount, where the diff result is fresh; a plain effect
  // may see a stale (pre-recompute) result, so it restores saved positions only
  // and leaves first visits armed.
  const consumePendingReveal = useCallback((allowRevealFromLineChanges: boolean) => {
    const diffEditor = diffEditorRef.current;
    const memoryKey = scrollMemoryKeyRef.current;
    if (diffEditor === null) return;
    if (pendingRevealRef.current !== memoryKey) return;
    if (!contentMatchesRef.current) return;

    const saved = getSavedDiffScroll(memoryKey);
    if (saved === undefined && !allowRevealFromLineChanges) return;
    const lineChanges = saved === undefined ? diffEditor.getLineChanges() : null;
    const action = resolveDiffScrollAction(saved, lineChanges);
    // null means the diff is not computed yet: stay armed for the next event.
    if (action === null) return;

    const modifiedEditor = diffEditor.getModifiedEditor();
    pendingRevealRef.current = null;
    const applyPosition = () => {
      if (action.kind === 'restore') {
        // Never hand Monaco an offset the current layout cannot reach. A diff
        // editor's height depends on the alignment view zones, so the same file
        // is shorter before its diff is computed and shorter again once
        // unchanged regions fold - a position saved against a taller layout
        // saturates at the bottom instead. scrollLeft is left unclamped: it does
        // not feed the visible-line-range computation this guards.
        modifiedEditor.setScrollTop(
          clampDiffScrollTop(
            action.position.scrollTop,
            modifiedEditor.getScrollHeight(),
            modifiedEditor.getLayoutInfo().height,
          ),
        );
        modifiedEditor.setScrollLeft(action.position.scrollLeft);
      } else if (action.kind === 'revealLineInCenter') {
        modifiedEditor.revealLineInCenter(action.lineNumber, monacoRef.current?.editor.ScrollType.Immediate);
      } else {
        modifiedEditor.setScrollTop(0);
        modifiedEditor.setScrollLeft(0);
      }
      // Seed the tracked position so leaving without further scrolling still
      // commits the position we just applied.
      lastScrollRef.current = {
        key: memoryKey,
        scrollTop: modifiedEditor.getScrollTop(),
        scrollLeft: modifiedEditor.getScrollLeft(),
      };
    };
    applyPosition();
    // Once more when the deleted lines are drawn (markDiffLaidOut), unless the user moves first.
    appliedRevealRef.current = { apply: applyPosition };
  }, []);

  // When the panel rolled into this file from an adjacent one, jump to its
  // first/last change instead of restoring the saved scroll. Returns true once
  // applied, or while the request still waits on the diff, so the caller skips
  // the normal saved-scroll reveal; false once abandoned because the file has
  // no changes.
  const consumePendingChangeFocus = useCallback((): boolean => {
    const focus = pendingChangeFocusRef.current;
    if (!focus) return false;
    if (!contentMatchesRef.current) return false; // wait until this file's content shows
    // A freshly mounted editor (rolling out of an image or binary file, whose
    // pane has none) has not computed its diff yet: null, not empty. Keep the
    // request for onDidUpdateDiff, and hold off the saved-scroll restore that
    // would otherwise land the file on its remembered position instead.
    if (diffEditorRef.current?.getLineChanges() === null) return true;
    const positioned = navigateToChange(focus);
    // Clear the request either way: a rolled-into file with no changes must not
    // keep re-triggering on every later diff update.
    pendingChangeFocusRef.current = null;
    onPendingChangeFocusConsumedRef.current?.();
    if (positioned) pendingRevealRef.current = null; // positioned explicitly
    return positioned;
  }, [navigateToChange]);

  const handleEditorMount = useCallback((diffEditor: MonacoDiffEditor, monacoInstance: Monaco, mountContent: DiffEditorContent) => {
    diffEditorRef.current = diffEditor;
    monacoRef.current = monacoInstance;
    // The container rendered veiled. This starts the cap on that veil (see veilFirstLayout).
    veilFirstLayout();
    // The library built the models from the content MountContentDiffEditor
    // held at its mount, which is what the swap compares against.
    appliedContentRef.current = { ...mountContent, editor: diffEditor };
    // Adopt the view model the library attached before this ran, so the first
    // swap disposes it like any other (see readAttachedViewModel). Disposing
    // the last one with its editor is not done here: the library calls this a
    // render after it attached that view model, and a window closed in between
    // never gets here (Sentry DESKTOP-4D, see disposeViewModelWithEditor).
    ownedViewModelRef.current = readAttachedViewModel(diffEditor);
    // Keep the ORIGINAL editor wrappable. Monaco force-sets BOTH wordWrap overrides to
    // 'off' on it whenever the diff renders inline ("never wrap hidden editor"), but its
    // side-by-side branch restores only wordWrapOverride1, and override2 outranks
    // override1 - so after any inline pass the LEFT pane never wraps again. Every narrow
    // pane hits this, because Monaco collapses to inline on its own below its ~900px
    // breakpoint. Clearing override2 is safe in both modes: while inline, override1 is
    // still 'off' and keeps the hidden editor unwrapped.
    // The first override is baked into the CONSTRUCTION options (Monaco measures a zero
    // width before the first layout, so it builds the pair inline) and lands before this
    // handler can listen, hence the direct clear as well as the listener.
    // See diffEditorEditors.js _adjustOptionsForLeftHandSide.
    const originalEditor = diffEditor.getOriginalEditor();
    const wordWrapOverride2Option = monacoInstance.editor.EditorOption.wordWrapOverride2;
    originalEditor.updateOptions({ wordWrapOverride2: 'inherit' });
    originalEditor.onDidChangeConfiguration((event) => {
      if (!event.hasChanged(wordWrapOverride2Option)) return;
      if (originalEditor.getOption(wordWrapOverride2Option) === 'inherit') return;
      originalEditor.updateOptions({ wordWrapOverride2: 'inherit' });
    });

    const modifiedEditor = diffEditor.getModifiedEditor();
    // A position the user takes over is theirs: markDiffLaidOut re-applies the first one only
    // until the user scrolls, clicks or types in the editor. Monaco has no public wheel event,
    // so these listen on its container in the capture phase.
    const dropAppliedReveal = () => {
      appliedRevealRef.current = null;
    };
    const editorContainer = diffEditor.getContainerDomNode();
    for (const eventName of ['wheel', 'pointerdown', 'keydown'] as const) {
      editorContainer.addEventListener(eventName, dropAppliedReveal, { capture: true, passive: true });
    }
    modifiedEditor.onDidScrollChange(() => {
      // Ignore clamp noise: events fired while the content swap detaches and
      // reattaches the models, while the displayed content belongs to another
      // file, or before this file has been positioned.
      if (contentSwapInProgressRef.current) return;
      if (!contentMatchesRef.current) return;
      if (pendingRevealRef.current === scrollMemoryKeyRef.current) return;
      lastScrollRef.current = {
        key: scrollMemoryKeyRef.current,
        scrollTop: modifiedEditor.getScrollTop(),
        scrollLeft: modifiedEditor.getScrollLeft(),
      };
    });
    // Diff recomputes asynchronously; reveal the first change only once it has
    // finished. The content swap builds a fresh diff view model, whose line
    // changes stay null until its own diff lands, so a reveal can no longer
    // read the previous content's changes.
    diffEditor.onDidUpdateDiff(() => {
      // Detaching the models clears the diff, which fires this with no model.
      if (contentSwapInProgressRef.current) return;
      // A cross-file roll-in jumps to the first/last change; otherwise restore
      // the saved scroll / first-change reveal.
      if (!consumePendingChangeFocus()) consumePendingReveal(true);
      // Re-apply the fold for the freshly computed diff (a file switch keeps the
      // editor mounted, so the option never transitions on its own).
      applyCollapseFold();
      // Re-target the blame gutter at the freshly swapped model.
      applyBlameDecorations();
    });
    // Content that arrived while monaco was loading goes in now, detached like
    // any other change.
    swapDiffContent();
    // The diff may have finished before onMount attached these listeners.
    if (!consumePendingChangeFocus()) consumePendingReveal(true);
    applyCollapseFold();
    applyBlameDecorations();
    attachLineCommentPick(diffEditor, monacoInstance);
  }, [veilFirstLayout, swapDiffContent, consumePendingReveal, consumePendingChangeFocus, applyCollapseFold, applyBlameDecorations, attachLineCommentPick]);

  // Arm on entering a file; on leaving, commit the tracked scroll under the
  // outgoing key. One cleanup path covers file switch, panel close, dialog
  // close, and ChangesPanel remount (expand/collapse).
  useEffect(() => {
    pendingRevealRef.current = scrollMemoryKey;
    // Restart next/prev-change navigation from the top of each new file.
    changeIndexRef.current = -1;
    return () => {
      const lastScroll = lastScrollRef.current;
      // Commit only a position tracked for this exact key and only after it was
      // positioned (pending consumed). A file switched away from before its
      // content/positioning arrived stays unvisited.
      if (
        lastScroll !== null &&
        lastScroll.key === scrollMemoryKey &&
        pendingRevealRef.current !== scrollMemoryKey
      ) {
        saveDiffScroll(scrollMemoryKey, {
          scrollTop: lastScroll.scrollTop,
          scrollLeft: lastScroll.scrollLeft,
        });
      }
    };
  }, [scrollMemoryKey]);

  // Fast-path restore: a saved scrollTop does not depend on the diff, so apply
  // it as soon as the displayed content matches instead of waiting a full diff
  // recompute cycle (avoids a visible top-of-file flash on revisit). First
  // visits stay armed until onDidUpdateDiff because getLineChanges() may be
  // stale here.
  useEffect(() => {
    consumePendingReveal(false);
  }, [scrollMemoryKey, contentFilePath, diffEditorHidden, consumePendingReveal]);

  // The binary placeholder, the markdown preview and the image view all unmount
  // the child DiffEditor, which disposes the editor before this parent effect
  // runs. Drop the stale ref so nothing (the whitespace/collapse effects below,
  // reachable from the Changes settings tab while previewing) touches a disposed
  // editor; onMount repopulates it on remount.
  useEffect(() => {
    if (diffEditorHidden) {
      diffEditorRef.current = null;
      blameDecorationsRef.current = null;
    }
  }, [diffEditorHidden]);

  // Coming back from a hidden editor (leaving a preview) mounts a brand-new
  // DiffEditor for the same file. The per-file arm effect above is keyed on
  // scrollMemoryKey, so it does not fire on a preview toggle - without this, the
  // fresh editor would open at Monaco's default top instead of the file's
  // remembered/first-change position. Re-arm the reveal on the true->false
  // transition so onMount restores it, mirroring a file open. (Deliberately not
  // saving the live scroll on the false->true transition: the DiffEditor's
  // disposal fires a clamp-to-zero scroll event, which would poison the saved
  // position.)
  const previousDiffEditorHiddenRef = useRef(diffEditorHidden);
  useEffect(() => {
    const wasHidden = previousDiffEditorHiddenRef.current;
    previousDiffEditorHiddenRef.current = diffEditorHidden;
    if (wasHidden && !diffEditorHidden) {
      pendingRevealRef.current = scrollMemoryKey;
      changeIndexRef.current = -1;
    }
  }, [diffEditorHidden, scrollMemoryKey]);

  // Rolling into a file that has no editor (an image, a binary) leaves nothing
  // to land the first/last change on, and only an editor event consumes the
  // request. Clear it here, or it would wait for the next text file the user
  // CLICKS and jump that one to its first change instead of restoring its scroll.
  useEffect(() => {
    // An SVG preview has no editor either, so it clears too. A roll-in never
    // arrives in one, since a file change resets the preview to the diff.
    if (diffEditorHidden && !markdownPreviewActive && pendingChangeFocus) onPendingChangeFocusConsumed?.();
  }, [diffEditorHidden, markdownPreviewActive, pendingChangeFocus, onPendingChangeFocusConsumed]);

  // Apply whitespace changes to the live editor so a toolbar or settings toggle
  // takes effect immediately, not just on the next file open.
  useEffect(() => {
    diffEditorRef.current?.updateOptions({ ignoreTrimWhitespace: ignoreWhitespace });
  }, [ignoreWhitespace]);

  // Same for wrap. wordWrap is a BASE editor option, not a diff one, but Monaco's
  // diff widget forwards changed base options down to both sub-editors, and its own
  // diffWordWrap stays at 'inherit', so this reaches split and inline alike.
  useEffect(() => {
    diffEditorRef.current?.updateOptions({ wordWrap: wrapLines ? 'on' : 'off' });
  }, [wrapLines]);

  // Same for the narrow-pane behavior. Monaco's own useInlineViewWhenSpaceIsLimited
  // (default true, breakpoint ~900px) is what silently renders a narrow pane inline
  // regardless of the Side by side selection; the setting exposes the escape hatch
  // (VS Code's diffEditor.useInlineViewWhenSpaceIsLimited parity). With it off, the
  // inline pass never fires, and the wordWrapOverride2 repair in handleEditorMount
  // becomes a harmless no-op.
  useEffect(() => {
    diffEditorRef.current?.updateOptions({ useInlineViewWhenSpaceIsLimited: inlineWhenNarrow });
  }, [inlineWhenNarrow]);

  // Monaco 0.57 (vscode commit cd2e918a) LATCHES a diff inline when a resize the
  // pointer is driving (a splitter drag, an OS window-edge drag) widens it past
  // the breakpoint, so the view does not flip mid-drag. The latch resets only when
  // the width drops back to the breakpoint or below, when an option's VALUE
  // changes, or when the diff gets new model objects. Every new file resets it:
  // the content swap detaches and reattaches the models, and the widget's
  // setDiffModel resets the latch whenever the models it holds change. But the
  // viewer re-sends identical options on every render, so pressing Side by side
  // on a latched diff changed nothing and the button did nothing. Moving the
  // breakpoint by one pixel and back is a value change that resets the latch
  // without flipping the render mode in between.
  const rearmSideBySide = useCallback(() => {
    const editor = diffEditorRef.current;
    if (!editor) return;
    editor.updateOptions({ renderSideBySideInlineBreakpoint: DIFF_INLINE_BREAKPOINT_PX + 1 });
    editor.updateOptions({ renderSideBySideInlineBreakpoint: DIFF_INLINE_BREAKPOINT_PX });
  }, []);

  // The same latch catches a host's width animation (the task window's Expand
  // changes): a pointer held at any moment while the pane is still widening reads
  // to Monaco as a drag. layout() takes the final width first, so no later
  // measurement of it can latch again, then the latch is cleared.
  useEffect(() => {
    diffEditorRef.current?.layout();
    rearmSideBySide();
  }, [paneSettleCount, rearmSideBySide]);

  // Re-apply the fold whenever collapse is toggled. The diff is already loaded
  // here, so applyCollapseFold's disable -> enable is the transition Monaco honors.
  useEffect(() => {
    applyCollapseFold();
  }, [collapseUnchanged, applyCollapseFold]);

  // Clear any pending fold re-apply on unmount so it never touches a disposed editor.
  useEffect(() => () => {
    if (collapseTimerRef.current !== null) clearTimeout(collapseTimerRef.current);
  }, []);

  // Publish this viewer's live state to monaco's error funnel
  // (src/renderer/monaco-error-funnel.ts). The funnel receives only the error,
  // so it calls this reader synchronously at the moment of a throw it reports
  // as handled (Sentry DESKTOP-19). Registered once per mount: the reader reads
  // refs at call time, so the binary placeholder, the previews and the image
  // view, which null diffEditorRef, need no re-register.
  useEffect(() => registerDiffViewerSnapshotReader(() => {
    const diffEditor = diffEditorRef.current;
    if (diffEditor === null) return null;
    return snapshotDiffViewer(diffEditor, {
      viewMode: viewModeRef.current,
      language: languageRef.current,
      hideUnchangedRegions: collapseUnchangedRef.current,
      foldReenablePending: collapseTimerRef.current !== null,
      foldReenableInProgress: foldReenableInProgressRef.current,
      contentMatches: contentMatchesRef.current,
    });
  }), []);

  // Keyboard navigation: next/prev change, rolling into the adjacent file at a
  // boundary. Gated on the window being focused; capture phase so it beats the
  // embedded terminal. Also gated off while previewing markdown: the diff editor
  // is unmounted then, so there are no line changes to navigate. The image view
  // keeps the keys: with no editor, navigateChange rolls straight to the
  // adjacent file, which is how a branch of screenshots is stepped through.
  // Bound here because the diff editor owns the line changes.
  const changeNavigationEnabled = isFocused && !markdownPreviewActive;
  useKeybinding('changes.nextChange', () => navigateChange('next'), { capture: true, enabled: changeNavigationEnabled });
  useKeybinding('changes.prevChange', () => navigateChange('prev'), { capture: true, enabled: changeNavigationEnabled });

  // Reliable copy: Monaco's own Ctrl+C routes through the web clipboard, which
  // rejects once the document loses focus. Capture ahead of Monaco (capture
  // phase + default preventDefault) and write via the focus-independent
  // main-process clipboard instead. Scoped to when a diff sub-editor actually
  // holds focus so it never hijacks Ctrl+C elsewhere (e.g. the file filter).
  useKeybinding('changes.copy', () => {
    const diffEditor = diffEditorRef.current;
    if (diffEditor) copyDiffSelection(diffEditor);
  }, {
    capture: true,
    enabled: isFocused && !diffEditorHidden,
    when: () => {
      const diffEditor = diffEditorRef.current;
      return !!diffEditor
        && (diffEditor.getModifiedEditor().hasTextFocus() || diffEditor.getOriginalEditor().hasTextFocus());
    },
  });

  // Right-click Copy / Select All: the main process's showTerminalAwareContextMenu
  // shows the native OS Copy/Paste/Select All menu (same as everywhere else in
  // the app - Monaco no longer preempts it now that contextmenu:false is set
  // below). Its Copy and Select All items dispatch 'diff-copy' / 'diff-select-all'
  // CustomEvents when the click lands over a '.monaco-diff-editor' rather than
  // running document.execCommand, which is unreliable for Copy (focus loss) and
  // a no-op for Select All (Monaco's selection model is outside the browser's
  // native document Selection) - mirroring the terminal's 'terminal-copy' /
  // 'terminal-select-all' handling in useTerminal.ts. Scope to THIS instance's
  // container (isInside) so two co-mounted DiffViewers (two task windows open
  // on Changes) don't both react to one right-click.
  useEffect(() => {
    // The click coordinates the main-process context menu forwarded, or null
    // when the event carries no positional detail.
    const pointOf = (event: Event): { x: number; y: number } | null => {
      const { x, y } = (event as CustomEvent).detail || {};
      if (x == null || y == null) return null;
      return { x, y };
    };
    const isInside = (point: { x: number; y: number }): boolean => {
      const el = editorContainerRef.current;
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
    };
    // Which sub-editor the user right-clicked in, resolved from the click POINT
    // rather than hasTextFocus(): the native context menu (Menu.popup) steals
    // document focus before this handler runs, so both sub-editors report no
    // text focus and a focus-based check would always fall back to the modified
    // pane (silently mistargeting the original pane in split view). The click
    // point is reliable whether or not focus was restored. Falls back to the
    // modified editor, which is the only pane laid out in inline view.
    const subEditorAtPoint = (
      diffEditor: MonacoDiffEditor,
      point: { x: number; y: number },
    ): MonacoEditorNamespace.ICodeEditor => {
      const originalEditor = diffEditor.getOriginalEditor();
      const originalNode = originalEditor.getDomNode();
      if (originalNode) {
        const rect = originalNode.getBoundingClientRect();
        if (rect.width > 0
          && point.x >= rect.left && point.x <= rect.right
          && point.y >= rect.top && point.y <= rect.bottom) {
          return originalEditor;
        }
      }
      return diffEditor.getModifiedEditor();
    };
    const handleDiffCopy = (event: Event) => {
      const point = pointOf(event);
      if (!point || !isInside(point)) return;
      const diffEditor = diffEditorRef.current;
      if (diffEditor) copyDiffSelection(diffEditor, subEditorAtPoint(diffEditor, point));
    };
    const handleDiffSelectAll = (event: Event) => {
      const point = pointOf(event);
      if (!point || !isInside(point)) return;
      const diffEditor = diffEditorRef.current;
      if (!diffEditor) return;
      const editor = subEditorAtPoint(diffEditor, point);
      const model = editor.getModel();
      if (!model) return;
      editor.focus();
      editor.setSelection(model.getFullModelRange());
    };
    window.addEventListener('diff-copy', handleDiffCopy);
    window.addEventListener('diff-select-all', handleDiffSelectAll);
    return () => {
      window.removeEventListener('diff-copy', handleDiffCopy);
      window.removeEventListener('diff-select-all', handleDiffSelectAll);
    };
  }, []);

  return (
    <div className="flex flex-col h-full">
      {/* Toolbar. The minimum height is what its 28px buttons give it (plus
          padding and border), so a state that shows no buttons (an image in
          Slider, Overlay or Diff, or an added image) does not shrink the row
          and shift the pane up by 12px. */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-edge flex-shrink-0 min-h-[41px]">
        <FileCode size={12} className="text-fg-muted flex-shrink-0" />
        {/* min-w-0 lets a long path truncate instead of setting the row's
            minimum width, which pushed a narrow pane past the window's edge. */}
        <span className="text-xs text-fg-secondary truncate min-w-0">{filePath}</span>
        <span className={`text-xs ${statusConfig.colorClass} flex-shrink-0`}>{translateText(statusConfig.label)}</span>

        <div className="ml-auto flex items-center gap-1">
          {/* Markdown files toggle between the diff and a rendered preview of the
              new content, and SVGs between the diff and the image view. Only
              shown for those; while previewing, the diff-only controls below
              are hidden since they do not apply to a rendered view. */}
          {(isMarkdown || isPreviewableSvg) && (
            <Tooltip label={previewToggleLabel}>
              <button
                onClick={() => setShowPreview((value) => !value)}
                className={toolbarButtonClass(previewActive)}
                aria-label={previewToggleLabel}
                aria-pressed={previewActive}
                data-testid={isMarkdown ? 'diff-markdown-preview' : 'diff-svg-preview'}
              >
                <Eye size={16} />
              </button>
            </Tooltip>
          )}

          {/* The image view keeps only the layout toggle, and only where it
              applies: Side by side with both images (the toggle stacks them). */}
          {showImageLayoutToggle && (
            <>
              {isPreviewableSvg && <div className="w-px h-4 bg-edge mx-1" aria-hidden="true" />}
              <Tooltip label={t`Side by side`}>
                <button
                  onClick={() => onViewModeChange('split')}
                  className={toolbarButtonClass(viewMode === 'split')}
                  aria-label={t`Side by side`}
                  data-testid="diff-view-split"
                >
                  <Columns2 size={16} />
                </button>
              </Tooltip>
              <Tooltip label={t({ message: 'Stacked', context: 'image compare mode' })}>
                <button
                  onClick={() => onViewModeChange('inline')}
                  className={toolbarButtonClass(viewMode === 'inline')}
                  aria-label={t({ message: 'Stacked', context: 'image compare mode' })}
                  data-testid="diff-view-inline"
                >
                  <Rows2 size={16} />
                </button>
              </Tooltip>
            </>
          )}

          {!previewActive && !imageViewActive && (
            <>
              {isMarkdown && <div className="w-px h-4 bg-edge mx-1" aria-hidden="true" />}

              {/* Next / previous change navigation. The tips draw the LIVE
                  combos as key chips (rebind-aware through `keys`), never
                  hardcoded strings. */}
              <Tooltip label={t`Previous change`} keys="changes.prevChange">
                <button
                  onClick={() => navigateChange('prev')}
                  className={toolbarButtonClass(false)}
                  aria-label={t`Previous change`}
                  data-testid="diff-prev-change"
                >
                  <ChevronUp size={16} />
                </button>
              </Tooltip>
              <Tooltip label={t`Next change`} keys="changes.nextChange">
                <button
                  onClick={() => navigateChange('next')}
                  className={toolbarButtonClass(false)}
                  aria-label={t`Next change`}
                  data-testid="diff-next-change"
                >
                  <ChevronDown size={16} />
                </button>
              </Tooltip>

              <div className="w-px h-4 bg-edge mx-1" aria-hidden="true" />

              {/* Layout mode stays a pair of icon buttons: side-by-side vs
                  unified is the one diff control with a settled cross-tool
                  glyph (GitHub ships this exact toggle), and it is flipped
                  often enough to earn permanent space. */}
              <Tooltip label={t`Side by side`} detail={inlineWhenNarrow ? t`A narrow pane renders inline` : undefined}>
                <button
                  onClick={() => {
                    // Already split but showing inline after a widening drag:
                    // the click is the user asking for side by side, so clear
                    // Monaco's latch (rearmSideBySide). A narrow pane stays inline.
                    if (viewMode === 'split') rearmSideBySide();
                    onViewModeChange('split');
                  }}
                  className={toolbarButtonClass(viewMode === 'split')}
                  aria-label={t`Side by side`}
                  data-testid="diff-view-split"
                >
                  <Columns2 size={16} />
                </button>
              </Tooltip>
              <Tooltip label={t({ message: 'Inline', context: 'image compare mode' })}>
                <button
                  onClick={() => onViewModeChange('inline')}
                  className={toolbarButtonClass(viewMode === 'inline')}
                  aria-label={t({ message: 'Inline', context: 'image compare mode' })}
                  data-testid="diff-view-inline"
                >
                  <Rows2 size={16} />
                </button>
              </Tooltip>

              <div className="w-px h-4 bg-edge mx-1" aria-hidden="true" />

              <DiffViewOptionsMenu
                blame={{
                  on: blameOn,
                  unavailable: blameUnavailable,
                  onToggle: () => setBlameOn((value) => !value),
                }}
              />
            </>
          )}
        </div>
      </div>

      {/* Editor area - Monaco stays mounted to avoid expensive re-initialization */}
      <div
        ref={editorAreaRef}
        className={`flex-1 min-h-0 relative${lineCommentPick.enabled ? ' line-pick-enabled' : ''}`}
        data-testid="diff-editor-area"
        data-diff-state={diffLaidOut ? 'laid-out' : 'pending'}
      >
        {imageViewActive ? (
          // Unlike Monaco, which keeps the previous file's text while the next
          // loads, the image view waits for THIS file's content, so a previous
          // image never paints under the new file's header.
          contentFilePath !== filePath ? (
            <div className="flex items-center justify-center h-full">
              <LoaderCircle size={20} className="animate-spin text-fg-muted" />
            </div>
          ) : image !== null ? (
            <ImageDiffView
              image={image}
              layout={viewMode}
              mode={imageCompareMode}
              onModeChange={setImageCompareMode}
              scalable={imageKind === 'svg'}
            />
          ) : (
            // This file's content arrived with no image: the fetch failed and
            // the host fell back to empty content. A spinner here would never end.
            <div className="flex flex-col items-center justify-center h-full gap-2 p-4 text-center" data-testid="diff-image-load-failed">
              <ImageOff size={22} className="text-fg-disabled" aria-hidden="true" />
              <span className="text-sm text-fg-muted"><Trans>Could not read this image</Trans></span>
            </div>
          )
        ) : binary ? (
          <div className="flex flex-col items-center justify-center h-full gap-2 p-4 text-center">
            <FileCode size={22} className="text-fg-disabled" />
            <span className="text-sm text-fg-muted"><Trans>Binary file - cannot display diff</Trans></span>
          </div>
        ) : contentFilePath === null ? (
          // Wait for the first content before mounting Monaco, so the editor is
          // never created with empty placeholder models (whose empty diff would
          // be misread as "no changes" for the first real file).
          <div className="flex items-center justify-center h-full">
            <LoaderCircle size={20} className="animate-spin text-fg-muted" />
          </div>
        ) : previewActive ? (
          // Rendered markdown preview. A deleted file (status 'D') has no new
          // content, so preview its old content; every other status previews the
          // new content - including a file legitimately emptied in the working
          // tree, which must render blank rather than fall back to the stale old
          // text. MarkdownRenderer's document variant renders it the way GitHub
          // shows a repository file (see MarkdownDocumentOptions).
          //
          // Like the image view, it waits for THIS file's content: a followed
          // link keeps the preview on, and the previous document must not paint
          // under the new file's header. Keyed by file and revision, so each
          // document opens at its top rather than at the previous one's scroll,
          // and a revision switch never shows the last revision's images.
          contentFilePath !== filePath ? (
            <div className="flex items-center justify-center h-full">
              <LoaderCircle size={20} className="animate-spin text-fg-muted" />
            </div>
          ) : (
            <div
              key={`${filePath}\n${scopeKey ?? ''}`}
              ref={previewScrollRef}
              data-testid="diff-markdown-preview-content"
              className="h-full overflow-y-auto px-6 py-4"
            >
              <MarkdownRenderer content={status === 'D' ? original : modified} documentOptions={documentOptions} />
            </div>
          )
        ) : (
          // On unmount (panel close, Changes<->Browser switch, file deselect),
          // @monaco-editor/react disposes this DiffEditor's two TextModels
          // before the widget, so a disposal listener throws a BugIndicatingError
          // ("TextModel got disposed before DiffEditorWidget model got reset")
          // and monaco resets its own model. It is benign and does not leak (both
          // models are disposed regardless of order); no stable release fixes
          // the order, and taking over disposal here would only add leak
          // surface. Do not "fix" it by adding keepCurrent*Model + manual
          // disposal. The thrown message is swallowed at monaco's error funnel
          // (monacoConfig.ts wraps errorHandler.unexpectedErrorHandler; pattern
          // list in src/shared/error-reporting/benign-renderer-errors.ts) so it no longer renders
          // red in the console, and the test harness filters the same message.
          // Upstream: https://github.com/suren-atoyan/monaco-react/issues/647
          // The content swap (see "Put new content into the mounted editor
          // DETACHED" above) keeps this intact, because it reuses these same two
          // models and never creates or disposes one. The diff view models it
          // swaps are disposed by the swap, and the last one is disposed with
          // the editor (disposeViewModelWithEditor in monaco-diff-view-model.ts).
          <div ref={editorContainerRef} className="h-full w-full" data-diff-veil="on">
            <MountContentDiffEditor
              height="100%"
              content={{ original, modified, language, contentKey }}
              theme={monacoTheme}
              // Set the theme BEFORE the editor is created. Without this, Monaco
              // creates the editor under its default light theme and only swaps to
              // the prop theme afterwards, painting one white frame. A fade hid
              // that frame; the slide-in reveal does not, so we prevent it here.
              beforeMount={(monacoInstance) => monacoInstance.editor.setTheme(monacoTheme)}
              onMount={handleEditorMount}
              options={{
                readOnly: true,
                originalEditable: false,
                renderSideBySide: viewMode === 'split',
                automaticLayout: true,
                scrollBeyondLastLine: false,
                minimap: { enabled: false },
                renderWhitespace: 'boundary',
                wordWrap: wrapLines ? 'on' : 'off',
                // Marks where a wrapped line was cut (Monaco 0.57). Only draws
                // while wrap is on, so it needs no toggle of its own.
                wordWrapIndicator: true,
                useInlineViewWhenSpaceIsLimited: inlineWhenNarrow,
                renderSideBySideInlineBreakpoint: DIFF_INLINE_BREAKPOINT_PX,
                // Pin the enclosing scope's header line while scrolling a long
                // hunk (VS Code's editor.stickyScroll).
                stickyScroll: { enabled: true },
                // The app's monospace stack, not Monaco's per-OS default.
                fontFamily: editorFontFamily,
                fontSize: 12,
                lineHeight: 18,
                // Monaco's default context menu also surfaces "Command Palette",
                // which is meaningless on a read-only embedded diff, and its Copy
                // action is unreliable (see copyDiffSelection). Disabling it lets
                // the native contextmenu event through to showTerminalAwareContextMenu.
                contextmenu: false,
                ...diffRenderOptions,
              }}
              // A non-null empty node when suppressed: a nullish `loading`
              // would fall back to @monaco-editor/react's default "Loading..."
              // text instead of showing nothing.
              loading={
                showEditorBootSpinner ? (
                  <div className="flex items-center justify-center h-full">
                    <LoaderCircle size={20} className="animate-spin text-fg-muted" />
                  </div>
                ) : (
                  <></>
                )
              }
            />
          </div>
        )}
        {!diffEditorHidden && lineCommentPick.field}
      </div>
    </div>
  );
}
