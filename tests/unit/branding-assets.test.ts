import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ACTIVITY_MARK_NAMES } from '../../src/renderer/components/ActivityMark';
import { RENDERABLE_FRAME_KEYS } from '../../src/renderer/components/onboarding/OverseerMascot';

// Desktop icons are consumed directly from node_modules/@kangentic/branding (see
// electron-builder.yml and src/main/window-utils.ts resolveIconPath) instead of a hand-placed
// resources/ folder. This guard pins the subpath layout the app depends on, so a package
// restructure or a bad `npm update @kangentic/branding` fails CI loudly instead of shipping a
// missing/broken app icon.

const REPO_ROOT = path.resolve(__dirname, '../..');
const BRANDING_ROOT = path.join(REPO_ROOT, 'node_modules', '@kangentic', 'branding');
const DESKTOP_ASSETS_DIR = path.join(BRANDING_ROOT, 'resources', 'desktop');
const REQUIRED_DESKTOP_ICONS = ['icon.ico', 'icon.icns', 'icon.png'];
const FAVICON_ASSET = path.join(BRANDING_ROOT, 'assets', 'brandmark-small.svg');
const THEMED_MARK_ASSETS = [
  path.join(BRANDING_ROOT, 'assets', 'brandmark-mono.svg'),
  path.join(BRANDING_ROOT, 'assets', 'brandmark-mono-amber.svg'),
];
const BRAND_MARK_COMPONENT = 'src/renderer/components/BrandMark.tsx';
// The theme-tinted mark is for app chrome that sits on a themed surface. The
// welcome screen carries no mark beside its wordmark: the mascot above it is the
// brand there, so it is not in this list.
const BRAND_MARK_IMPORTERS = [
  'src/renderer/components/layout/TitleBar.tsx',
  // The one-color cut marks an artifact kept in a project (#1370).
  'src/renderer/components/artifacts/view/ArtifactCard.tsx',
];

// The Overseer mascot: consumed via the shipped animation contract
// (assets/mascot/animations.css + animations.json), never hand-authored
// timings (pixel-art-conventions.md) and never a hand-authored frame list.
// OverseerMascot.tsx supports a subset of the package's sequences and mounts
// each one's declared `mountFrames`; this pins that subset against the
// installed package so a branding upgrade that renames/drops a frame file
// fails here instead of shipping a broken <img>.
const MASCOT_DIR = path.join(BRANDING_ROOT, 'assets', 'mascot');
const MASCOT_CSS = path.join(MASCOT_DIR, 'animations.css');
const MASCOT_JSON = path.join(MASCOT_DIR, 'animations.json');
const MASCOT_COMPONENT = 'src/renderer/components/onboarding/OverseerMascot.tsx';
const MASCOT_IMPORTERS = [
  'src/renderer/components/layout/WelcomeScreen.tsx',
  'src/renderer/components/onboarding/WelcomeChecklistDialog.tsx',
];
// 'none' is included: OverseerMascot's default `sequence`, and a real entry in animations.json
// (mountFrames ['rest']). Leaving it out let the one sequence the component falls back to go
// unchecked by the frame-import test below.
const SUPPORTED_SEQUENCES = ['none', 'wave-once', 'blink-loop'];
// Which of those the PACKAGE must keep declaring. 'none' is deliberately absent: it is the
// component's own default meaning "no animation", and `mountFramesFor` falls back to restFrame when
// a sequence is missing, so upstream dropping that degenerate entry (`clip: []`) cannot break the
// mascot. Requiring it would redden CI on a package change with no consumer impact. The two
// ANIMATED sequences are different - losing one leaves the mascot frozen on its first frame.
// Derived, not a second hand-maintained list: a fourth supported sequence must be required too.
const REQUIRED_SEQUENCES = SUPPORTED_SEQUENCES.filter((key) => key !== 'none');

// The activity marks: the fifteen glyphs that express agent, terminal and workflow activity, consumed via the
// shipped contract (assets/activity/activity.css + activity.json) rather than hand-authored
// here, so desktop, web, and mobile cannot drift. ActivityMark.tsx is the single consumer; this
// pins the marks it renders against the installed package, so a branding upgrade that renames or
// drops one fails here instead of shipping a blank icon.
const ACTIVITY_DIR = path.join(BRANDING_ROOT, 'assets', 'activity');
const ACTIVITY_CSS = path.join(ACTIVITY_DIR, 'activity.css');
const ACTIVITY_JSON = path.join(ACTIVITY_DIR, 'activity.json');
const ACTIVITY_COMPONENT = 'src/renderer/components/ActivityMark.tsx';
// Read from the component's own export, never a hand-copied twin. These two tests exist to catch
// a mark the component renders but the package no longer ships; against a duplicate list they
// would keep passing while checking a name nobody renders, which is the drift they guard against.
const SUPPORTED_MARKS: readonly string[] = ACTIVITY_MARK_NAMES;
// Every renderer file that shows an activity mark goes through the shared component. Rendering a
// lucide glyph (or a fresh inline <svg>) for one of these states is the drift this set removes.
const ACTIVITY_MARK_CONSUMERS = [
  // The board card's body, shared with the Workflows canvas (TaskCard renders it).
  'src/renderer/components/board/task-card-view.tsx',
  'src/renderer/components/workflows/WorkflowHeader.tsx',
  // The open workflow's Workflows crumb: the rail item's mark, untoned, at the 16 floor.
  'src/renderer/components/workflows/WorkflowBreadcrumb.tsx',
  'src/renderer/components/workflows/WorkflowInspector.tsx',
  // A running workflow's state chip, on the Workflows list rows and in the inspector.
  'src/renderer/components/workflows/WorkflowStateChip.tsx',
  // The rail's Workflows item: workflow-working while one runs, workflow-idle otherwise.
  'src/renderer/components/layout/AppRail.tsx',
  'src/renderer/components/board/ActivityReasonTooltip.tsx',
  'src/renderer/components/sidebar/project-sidebar/SidebarActivityCounts.tsx',
  'src/renderer/components/command-bar/CommandTerminalIcon.tsx',
  // The Command Terminal's Stop glyph, drawn in each terminal's header and in the rail's Running list.
  'src/renderer/components/command-bar/StopButtonIcon.tsx',
  'src/renderer/components/dialogs/task-detail/TaskDetailHeader.tsx',
  // The project sidebar's paused count (#1366), drawn with `agent-paused`.
  'src/renderer/components/sidebar/project-sidebar/SidebarPausedCount.tsx',
  // The Agent Monitor shows the same agent activity as a board card, on three
  // surfaces, paused included (`agent-paused`). Only its finished state stays
  // lucide: the set ships no finished mark. `control-pause-*` is a CONTROL on the
  // 20 keyline, not an indicator on the 18.
  //
  // The places the monitor names ITSELF (the title-bar toggle, the panel header,
  // the empty state) are deliberately NOT on this list. Every mark means a live
  // agent STATE, so an identity glyph drawn from the set claims the surface is
  // idle; those three use a plain lucide icon instead.
  // The table's Activity cell and the Workflows list's draw their mark through the one shared
  // cell, so the table file itself no longer renders a mark.
  'src/renderer/components/board/ActivityCellContent.tsx',
  'src/renderer/components/monitor/MonitorCard.tsx',
  'src/renderer/components/monitor/MonitorSummaryCards.tsx',
];
// `ui-conventions.md` exempts five files from "use lucide, no inline SVGs". These three are exempt
// because each consumes a shipped branding asset. Anchoring the allowlist to real imports keeps the
// rule's list from becoming another thing that drifts.
const INLINE_SVG_EXEMPT_FILES = [
  BRAND_MARK_COMPONENT,
  ACTIVITY_COMPONENT,
  'src/renderer/components/command-bar/CommandTerminalIcon.tsx',
];
// The fourth draws instead of importing: the Workflows empty state's linked cards, a diagram no
// lucide glyph can draw. It has no branding import to anchor to, so it is held to what the rule
// says about it instead: it names the rule, paints theme tokens only, and never moves.
const DRAWN_INLINE_SVG_EXEMPT_FILES = [
  'src/renderer/components/workflows/NoWorkflowsIllustration.tsx',
];
// The fifth draws vendors' own marks (an agent's on its Accounts card, a tool's beside an
// artifact), from element data in `agent-marks.ts` and `artifact-platform-marks.ts` that
// `agent-marks.test.ts` holds to `currentColor`. It names the rule, never moves, and falls back
// to a lucide icon.
const VENDOR_MARK_EXEMPT_FILES = [
  'src/renderer/components/VendorMark.tsx',
];
const UI_CONVENTIONS_RULE = '.claude/rules/ui-conventions.md';

interface ActivityContractJson {
  floors: { indicator: number; control: number };
  marks: Record<string, { file: string; reducedMotion: string; minPx: number }>;
}

interface MascotAnimationsJson {
  restFrame: string;
  frames: Record<string, { file: string }>;
  sequences: Record<string, { mountFrames?: string[] }>;
}

/**
 * Every frame key a sequence needs MOUNTED: mirrors OverseerMascot's `mountFramesFor` exactly -
 * the declared `mountFrames`, with `restFrame` unioned in unconditionally.
 *
 * This used to be derived as "clip poses plus the idle rest frame", which was only ACCIDENTALLY
 * right for the three sequences the component supports. `clip` is what to PLAY; `mountFrames` is
 * what to MOUNT, and a sequence rests on `restFrame` when it ends and under reduced motion even
 * when its clip never names that frame. `running-loop` is the counterexample: clip+idle derives
 * step-a and step-b, misses rest, and a component mounting only that pair renders nothing at all
 * with motion off - while this test certified the set as complete. Read the declared contract.
 *
 * Deliberately tolerant of a missing sequence or absent `mountFrames`, exactly as the component is.
 * The dedicated mountFrames test below is what fails on that drift, with a better message than a
 * throw from inside this helper.
 */
function framesUsedBySequence(animations: MascotAnimationsJson, sequenceKey: string): string[] {
  const mountFrames = animations.sequences[sequenceKey]?.mountFrames ?? [];
  return [...new Set([...mountFrames, animations.restFrame])];
}

// electron-builder.yml has five distinct icon sites that were repointed at the
// @kangentic/branding desktop assets (extraResources' two `from:` entries, win.icon,
// mac.icon, linux.icon). A whole-file substring check (see below) only proves the phrase
// appears SOMEWHERE, so reverting any single site to a local resources/ path would still
// pass it. These per-site checks parse each site independently via a targeted regex (no
// added yaml dependency - js-yaml is only a transitive electron-builder dependency, not a
// declared package.json dependency of this project) so a single-site regression fails only
// that site's test.
const BRANDING_DESKTOP_PREFIX = 'node_modules/@kangentic/branding/resources/desktop/';

/** Extract the full indented body of a top-level YAML key (e.g. "win", "mac", "linux"):
 *  every line following "<key>:\n" up to (not including) the next unindented line. */
function extractTopLevelBlock(yamlSource: string, topLevelKey: string): string {
  const match = yamlSource.match(new RegExp(`\\n${topLevelKey}:\\n((?:[ \\t].*\\n?)*)`));
  if (!match) {
    throw new Error(`electron-builder.yml: could not find top-level key "${topLevelKey}:"`);
  }
  return match[1];
}

/** Extract the value of the first "icon:" line within an already-extracted top-level block. */
function extractIconFromBlock(block: string, siteName: string): string {
  const match = block.match(/icon:\s*(\S+)/);
  if (!match) {
    throw new Error(`electron-builder.yml: could not find "icon:" within the ${siteName} block`);
  }
  return match[1];
}

/** Extract every `- from: ...` / `to: ...` pair inside the extraResources list. */
function extractExtraResourcesEntries(yamlSource: string): Array<{ from: string; to: string }> {
  const block = extractTopLevelBlock(yamlSource, 'extraResources');
  const entries: Array<{ from: string; to: string }> = [];
  const entryPattern = /-\s*from:\s*(\S+)\s*\n\s*to:\s*(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = entryPattern.exec(block)) !== null) {
    entries.push({ from: match[1], to: match[2] });
  }
  return entries;
}

describe('electron-builder.yml icon sites (per-site)', () => {
  const electronBuilderConfig = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf-8');

  it('extraResources[0].from (icon.png) resolves under the branding desktop assets', () => {
    const entries = extractExtraResourcesEntries(electronBuilderConfig);
    const pngEntry = entries.find((entry) => entry.to === 'icon.png');
    expect(pngEntry, 'extraResources has no entry with to: icon.png').toBeDefined();
    expect(pngEntry?.from.startsWith(BRANDING_DESKTOP_PREFIX)).toBe(true);
  });

  it('extraResources[1].from (icon.ico) resolves under the branding desktop assets', () => {
    const entries = extractExtraResourcesEntries(electronBuilderConfig);
    const icoEntry = entries.find((entry) => entry.to === 'icon.ico');
    expect(icoEntry, 'extraResources has no entry with to: icon.ico').toBeDefined();
    expect(icoEntry?.from.startsWith(BRANDING_DESKTOP_PREFIX)).toBe(true);
  });

  it('win.icon resolves under the branding desktop assets', () => {
    const winBlock = extractTopLevelBlock(electronBuilderConfig, 'win');
    const icon = extractIconFromBlock(winBlock, 'win');
    expect(icon.startsWith(BRANDING_DESKTOP_PREFIX)).toBe(true);
  });

  it('mac.icon resolves under the branding desktop assets', () => {
    const macBlock = extractTopLevelBlock(electronBuilderConfig, 'mac');
    const icon = extractIconFromBlock(macBlock, 'mac');
    expect(icon.startsWith(BRANDING_DESKTOP_PREFIX)).toBe(true);
  });

  it('linux.icon resolves under the branding desktop assets', () => {
    const linuxBlock = extractTopLevelBlock(electronBuilderConfig, 'linux');
    const icon = extractIconFromBlock(linuxBlock, 'linux');
    expect(icon.startsWith(BRANDING_DESKTOP_PREFIX)).toBe(true);
  });
});

describe('@kangentic/branding desktop assets', () => {
  it('is installed', () => {
    const packageJsonPath = path.join(BRANDING_ROOT, 'package.json');
    expect(fs.existsSync(packageJsonPath), '@kangentic/branding is not installed; run npm install').toBe(true);
  });

  it('ships every desktop icon the app references', () => {
    const missing = REQUIRED_DESKTOP_ICONS.filter(
      (iconFilename) => !fs.existsSync(path.join(DESKTOP_ASSETS_DIR, iconFilename)),
    );
    expect(
      missing,
      `@kangentic/branding is missing expected resources/desktop/ assets:\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('electron-builder.yml and window-utils.ts reference @kangentic/branding', () => {
    const electronBuilderConfig = fs.readFileSync(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf-8');
    const windowUtilsSource = fs.readFileSync(path.join(REPO_ROOT, 'src/main/window-utils.ts'), 'utf-8');
    expect(electronBuilderConfig.includes('@kangentic/branding')).toBe(true);
    // window-utils.ts builds the path with segmented path.join() args (cross-platform-parity),
    // so '@kangentic' and 'branding' appear as separate string literals, not one joined literal.
    expect(windowUtilsSource.includes("'@kangentic'") && windowUtilsSource.includes("'branding'")).toBe(true);
  });

  it('ships the dev-server favicon asset and index.tsx references it', () => {
    expect(
      fs.existsSync(FAVICON_ASSET),
      '@kangentic/branding is missing assets/brandmark-small.svg (the documented dev-server favicon source)',
    ).toBe(true);
    const indexSource = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/index.tsx'), 'utf-8');
    expect(
      indexSource.includes('@kangentic/branding/assets/brandmark-small.svg'),
      'src/renderer/index.tsx should import the favicon from @kangentic/branding, not a local asset',
    ).toBe(true);
  });

  it('ships the themed in-app mark and BrandMark and its importers reference it', () => {
    const missing = THEMED_MARK_ASSETS.filter((assetPath) => !fs.existsSync(assetPath));
    expect(
      missing,
      `@kangentic/branding is missing themed brandmark assets:\n${missing.join('\n')}`,
    ).toEqual([]);

    const brandMarkSource = fs.readFileSync(path.join(REPO_ROOT, BRAND_MARK_COMPONENT), 'utf-8');
    expect(
      brandMarkSource.includes('@kangentic/branding/assets/brandmark-mono-amber.svg'),
      `${BRAND_MARK_COMPONENT} should import the theme-tinting brandmark from @kangentic/branding`,
    ).toBe(true);
    expect(
      brandMarkSource.includes('@kangentic/branding/assets/brandmark-mono.svg'),
      `${BRAND_MARK_COMPONENT} should import the one-color brandmark that marks a local artifact`,
    ).toBe(true);

    const notReferencing = BRAND_MARK_IMPORTERS.filter((relativePath) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      return !source.includes('BrandMark');
    });
    expect(
      notReferencing,
      `These renderer files should render the shared BrandMark component:\n${notReferencing.join('\n')}`,
    ).toEqual([]);
  });
});

describe('Overseer mascot', () => {
  it('ships the animation contract (animations.css + animations.json)', () => {
    expect(fs.existsSync(MASCOT_CSS), '@kangentic/branding is missing assets/mascot/animations.css').toBe(true);
    expect(fs.existsSync(MASCOT_JSON), '@kangentic/branding is missing assets/mascot/animations.json').toBe(true);
  });

  it('every frame animations.json names exists as a file in assets/mascot/', () => {
    const animations: MascotAnimationsJson = JSON.parse(fs.readFileSync(MASCOT_JSON, 'utf-8'));
    const missing = Object.entries(animations.frames)
      .filter(([, frame]) => !fs.existsSync(path.join(MASCOT_DIR, frame.file)))
      .map(([key, frame]) => `${key} -> ${frame.file}`);
    expect(missing, `animations.json names frame files that do not exist:\n${missing.join('\n')}`).toEqual([]);
  });

  it('animations.json still declares every animated sequence OverseerMascot.tsx plays', () => {
    const animations: MascotAnimationsJson = JSON.parse(fs.readFileSync(MASCOT_JSON, 'utf-8'));
    const missing = REQUIRED_SEQUENCES.filter((key) => !animations.sequences[key]);
    expect(
      missing,
      `@kangentic/branding dropped animated sequence(s) OverseerMascot.tsx still plays; the mascot would freeze on its first frame:\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('every sequence declares a non-empty mountFrames', () => {
    // `mountFrames` is what OverseerMascot mounts (branding 2.7.0+). A sequence that lost it would
    // fall back to restFrame alone and silently mount too little, so fail here instead. Checked
    // across EVERY sequence, not just the supported three, because the next sequence the component
    // adopts must already be safe to read.
    const animations: MascotAnimationsJson = JSON.parse(fs.readFileSync(MASCOT_JSON, 'utf-8'));
    const withoutMountFrames = Object.entries(animations.sequences)
      .filter(([, sequence]) => !sequence.mountFrames?.length)
      .map(([key]) => key);
    expect(
      withoutMountFrames,
      `animations.json sequence(s) declare no mountFrames; OverseerMascot reads it to decide what to mount:\n${withoutMountFrames.join('\n')}`,
    ).toEqual([]);
    expect(animations.restFrame, 'animations.json must name a restFrame').toBeTruthy();
  });

  it('the shipped mascot CSS fills no animation, in either the longhand or the shorthand', () => {
    // Load-bearing for the app's Animations-off toggle, which zeroes `animation-duration` rather
    // than setting `animation: none` (see index.css `.no-motion`). A FILLED zero-duration animation
    // snaps to its 100% keyframe instead of resting on the canonical frame, so the mascot would
    // freeze mid-wave with motion off. Every track carries an explicit terminal keyframe instead.
    // OverseerMascot's docblock states this assumption; this is the check behind it.
    //
    // BOTH forms are checked. The shipped CSS writes its tracks as the `animation:` shorthand, so a
    // fill regression would most likely arrive as `... step-end 1 forwards`, which never contains
    // the longhand property name. Comments are stripped first: the double-arm-wave prose contains
    // the word "both", which would otherwise false-positive.
    const mascotCss = fs.readFileSync(MASCOT_CSS, 'utf-8');
    const declarations = mascotCss.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(
      /animation-fill-mode/.test(declarations),
      'assets/mascot/animations.css now sets animation-fill-mode; with Animations off (.no-motion zeroes animation-duration) a filled animation snaps to its 100% keyframe instead of resting on the canonical frame',
    ).toBe(false);
    expect(
      /animation:[^;}]*\b(?:forwards|backwards|both)\b/.test(declarations),
      'assets/mascot/animations.css now passes a fill-mode keyword in an `animation:` shorthand; same freeze-on-the-100%-keyframe consequence as the longhand above',
    ).toBe(false);
  });

  it('every frame key the supported sequences mount is one OverseerMascot can render', () => {
    // The file-name check below cannot see a KEY rename: upstream could rename `rest` to `idle`
    // while still shipping overseer.svg, the import would still be there, and that test would stay
    // green. `mountFramesFor` filters on the key, so the renamed frame would be dropped and the
    // default `sequence='none'` would mount NOTHING - a blank div, no crash, no error. Compare the
    // key sets instead, reading the component's own map rather than a hand-copied twin.
    const animations: MascotAnimationsJson = JSON.parse(fs.readFileSync(MASCOT_JSON, 'utf-8'));
    const unrenderable = [...new Set(
      SUPPORTED_SEQUENCES.flatMap((sequenceKey) => framesUsedBySequence(animations, sequenceKey)),
    )].filter((frameKey) => !RENDERABLE_FRAME_KEYS.includes(frameKey));
    expect(
      unrenderable,
      `animations.json names frame key(s) ${MASCOT_COMPONENT}'s FRAME_URLS does not declare; mountFramesFor drops them silently, so the mascot renders an empty div:\n${unrenderable.join('\n')}`,
    ).toEqual([]);
  });

  it('OverseerMascot.tsx imports every frame its supported sequences use', () => {
    const animations: MascotAnimationsJson = JSON.parse(fs.readFileSync(MASCOT_JSON, 'utf-8'));
    const mascotSource = fs.readFileSync(path.join(REPO_ROOT, MASCOT_COMPONENT), 'utf-8');

    const requiredFrameKeys = [...new Set(
      SUPPORTED_SEQUENCES.flatMap((sequenceKey) => framesUsedBySequence(animations, sequenceKey)),
    )];
    // Assert the keys resolve BEFORE indexing `frames`, so an upstream `mountFrames` entry naming a
    // frame the package no longer declares fails with this message instead of a raw TypeError.
    const undeclared = requiredFrameKeys.filter((frameKey) => !animations.frames[frameKey]);
    expect(
      undeclared,
      `animations.json mounts frame key(s) it does not declare under "frames":\n${undeclared.join('\n')}`,
    ).toEqual([]);

    const requiredFrameFiles = new Set(requiredFrameKeys.map((frameKey) => animations.frames[frameKey].file));
    const missingImports = [...requiredFrameFiles].filter(
      (file) => !mascotSource.includes(`@kangentic/branding/assets/mascot/${file}`),
    );
    expect(
      missingImports,
      `${MASCOT_COMPONENT} is missing an import for frame(s) its supported sequences use:\n${missingImports.join('\n')}`,
    ).toEqual([]);
  });

  it('OverseerMascot.tsx imports the shared animation stylesheet', () => {
    const mascotSource = fs.readFileSync(path.join(REPO_ROOT, MASCOT_COMPONENT), 'utf-8');
    expect(
      mascotSource.includes('@kangentic/branding/assets/mascot/animations.css'),
      `${MASCOT_COMPONENT} should import the shipped animations.css rather than hand-writing keyframes`,
    ).toBe(true);
  });

  it('the welcome screen and Get started panel render the shared OverseerMascot component', () => {
    const notReferencing = MASCOT_IMPORTERS.filter((relativePath) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      return !source.includes('OverseerMascot');
    });
    expect(
      notReferencing,
      `These renderer files should render the shared OverseerMascot component:\n${notReferencing.join('\n')}`,
    ).toEqual([]);
  });
});

describe('activity marks', () => {
  it('ships the activity contract (activity.css + activity.json)', () => {
    expect(fs.existsSync(ACTIVITY_CSS), '@kangentic/branding is missing assets/activity/activity.css').toBe(true);
    expect(fs.existsSync(ACTIVITY_JSON), '@kangentic/branding is missing assets/activity/activity.json').toBe(true);
  });

  it('every mark activity.json names exists as a file in assets/activity/', () => {
    const contract: ActivityContractJson = JSON.parse(fs.readFileSync(ACTIVITY_JSON, 'utf-8'));
    const missing = Object.entries(contract.marks)
      .filter(([, mark]) => !fs.existsSync(path.join(ACTIVITY_DIR, mark.file)))
      .map(([key, mark]) => `${key} -> ${mark.file}`);
    expect(missing, `activity.json names mark files that do not exist:\n${missing.join('\n')}`).toEqual([]);
  });

  it('activity.json still declares every mark ActivityMark.tsx renders', () => {
    const contract: ActivityContractJson = JSON.parse(fs.readFileSync(ACTIVITY_JSON, 'utf-8'));
    const missing = SUPPORTED_MARKS.filter((key) => !contract.marks[key]);
    expect(
      missing,
      `@kangentic/branding dropped mark(s) ActivityMark.tsx still renders:\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('every mark declares a reducedMotion strategy the CSS and the specs know', () => {
    // ActivityMark copies this value straight onto the root as `data-rest`, and the packaged
    // rule that kills a dash under reduced motion is `svg[data-rest="drop-dash"] *`. An upstream
    // rename to a fourth value would still render, still typecheck, and silently stop honoring
    // prefers-reduced-motion, so pin the closed set rather than just "is a string".
    const contract: ActivityContractJson = JSON.parse(fs.readFileSync(ACTIVITY_JSON, 'utf-8'));
    const strategies = ['static', 'keep-dash', 'drop-dash'];
    const unknown = SUPPORTED_MARKS
      .filter((key) => !strategies.includes(contract.marks[key]?.reducedMotion))
      .map((key) => `${key} -> ${contract.marks[key]?.reducedMotion}`);
    expect(
      unknown,
      `mark(s) declare a reducedMotion strategy outside ${strategies.join(' | ')}:\n${unknown.join('\n')}`,
    ).toEqual([]);
  });

  it('ActivityMark.tsx imports every supported mark as raw SVG', () => {
    // `?raw` (not `?url`) is required: the marks paint in currentColor so a call site can tint
    // them with text-active / text-attention, which an <img> could not inherit.
    const source = fs.readFileSync(path.join(REPO_ROOT, ACTIVITY_COMPONENT), 'utf-8');
    const missing = SUPPORTED_MARKS.filter(
      (key) => !source.includes(`@kangentic/branding/assets/activity/${key}.svg?raw`),
    );
    expect(
      missing,
      `${ACTIVITY_COMPONENT} is missing a ?raw import for mark(s):\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('ActivityMark.tsx imports the shared activity stylesheet', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, ACTIVITY_COMPONENT), 'utf-8');
    expect(
      source.includes('@kangentic/branding/assets/activity/activity.css'),
      `${ACTIVITY_COMPONENT} should import the shipped activity.css rather than hand-writing keyframes`,
    ).toBe(true);
  });

  it('pins the size floors the call sites are written against', () => {
    // SidebarActivityCounts' group rows render at 12 (the indicator floor exactly), TaskCard and
    // the sidebar project rows at 16, and the pause/stop controls at 20. If upstream raises a
    // floor, those call sites need revisiting - the 12px group row has no headroom at all.
    const contract: ActivityContractJson = JSON.parse(fs.readFileSync(ACTIVITY_JSON, 'utf-8'));
    expect(contract.floors.indicator, 'indicator floor changed; recheck the 12px sidebar group size').toBe(12);
    expect(contract.floors.control, 'control floor changed; recheck the pause/stop button sizes').toBe(16);
  });

  it('every activity surface renders the shared ActivityMark component', () => {
    const notReferencing = ACTIVITY_MARK_CONSUMERS.filter((relativePath) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      return !source.includes('ActivityMark');
    });
    expect(
      notReferencing,
      `These renderer files should render the shared ActivityMark component:\n${notReferencing.join('\n')}`,
    ).toEqual([]);
  });

  it('the inline-SVG exemption in ui-conventions.md matches the files that actually consume branding art', () => {
    const notExempt = INLINE_SVG_EXEMPT_FILES.filter((relativePath) => {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      // Either it pulls a branding asset directly, or it wraps the component that does.
      return !source.includes('@kangentic/branding/assets') && !source.includes('ActivityMark');
    });
    expect(
      notExempt,
      `ui-conventions.md exempts these from the lucide-only rule, but they no longer consume branding art:\n${notExempt.join('\n')}`,
    ).toEqual([]);
  });

  it('a drawn inline-SVG exemption names the rule, paints theme tokens only, and never moves', () => {
    for (const relativePath of DRAWN_INLINE_SVG_EXEMPT_FILES) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      expect(source.includes('<svg'), `${relativePath} is exempt for its inline <svg> but draws none`).toBe(true);
      expect(source.includes('ui-conventions.md'), `${relativePath} should say in a comment why ui-conventions.md exempts it`).toBe(true);
      // A hex literal would not follow a light theme; theme tokens do.
      expect(source.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], `${relativePath} paints a hex color instead of a theme token`).toEqual([]);
      expect(source.match(/animate-|transition|@keyframes|<animate/g) ?? [], `${relativePath} is meant to be static`).toEqual([]);
    }
  });

  it('a vendor-mark exemption names the rule, never moves, and falls back to a lucide icon', () => {
    for (const relativePath of VENDOR_MARK_EXEMPT_FILES) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf-8');
      expect(source.includes('<svg'), `${relativePath} is exempt for its inline <svg> but draws none`).toBe(true);
      expect(source.includes('ui-conventions.md'), `${relativePath} should say in a comment why ui-conventions.md exempts it`).toBe(true);
      expect(source.match(/animate-|transition|@keyframes|<animate/g) ?? [], `${relativePath} is meant to be static`).toEqual([]);
      expect(source.includes("from 'lucide-react'"), `${relativePath} should fall back to a lucide icon for an agent with no mark`).toBe(true);
    }
  });

  it('the rule\'s Icons bullet names exactly the files this test exempts', () => {
    const rule = fs.readFileSync(path.join(REPO_ROOT, UI_CONVENTIONS_RULE), 'utf-8');
    const bulletStart = rule.indexOf('- **Icons:**');
    expect(bulletStart, `${UI_CONVENTIONS_RULE} has no Icons bullet`).toBeGreaterThanOrEqual(0);
    const bulletEnd = rule.indexOf('\n- **', bulletStart + 1);
    const bullet = rule.slice(bulletStart, bulletEnd < 0 ? undefined : bulletEnd);
    const named = [...bullet.matchAll(/`(components\/[^`]+\.tsx)`/g)].map((match) => `src/renderer/${match[1]}`).sort();
    const listed = [...INLINE_SVG_EXEMPT_FILES, ...DRAWN_INLINE_SVG_EXEMPT_FILES, ...VENDOR_MARK_EXEMPT_FILES].sort();
    expect(named, `${UI_CONVENTIONS_RULE}'s Icons bullet and this test's exempt lists disagree`).toEqual(listed);
  });
});
