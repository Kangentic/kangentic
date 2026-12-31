/**
 * One icon, one story (`.claude/rules/ui-conventions.md`, "One icon, one story").
 *
 * What a user loses if this goes: an icon they learned in one place stops meaning one thing.
 * The #1368 sweep found ten lucide glyphs that told two stories at once (LayoutGrid was a
 * settings tab, a dialog row and a canvas tool; Zap was both automation triggers and command
 * shortcuts) and fixed each. This pins every settled icon to the files that use it for its
 * story, so a new site has to either pick another glyph or join the story on purpose by adding
 * its file here. It reads source text because it is a convention across files.
 *
 * A look-alike counts as the icon it resembles (CircleGauge is Gauge in a circle), so it has to
 * pass the same list. Icons a user picks and stores by name (column and shortcut icons) never
 * appear as a lucide import here, so they are out of its reach by design.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const rendererRoot = path.join(__dirname, '../../src/renderer');

interface IconStory {
  /** The one thing the icon means in the app. */
  story: string;
  /** Every renderer file (relative, `/`-separated) that imports it, sorted. */
  files: readonly string[];
}

/** The icon registry imports the glyphs a stock board or shortcut names by stored name. */
const REGISTRY = 'utils/icon-registry.ts';

const ICON_STORIES: Readonly<Record<string, IconStory>> = {
  LayoutGrid: { story: 'the Agent Monitor cards view', files: ['components/monitor/MonitorToolbar.tsx'] },
  Zap: { story: 'an automation trigger', files: ['components/dialogs/board-manager/EditAutomationDialog.tsx', REGISTRY] },
  Layers: { story: 'the To Do column role', files: ['components/workflows/WorkflowInspector.tsx', REGISTRY, 'utils/swimlane-icons.tsx'] },
  Users: { story: 'your agent accounts', files: ['components/settings/AppSettingsPanel.tsx'] },
  GitFork: { story: 'a git worktree', files: ['components/settings/tabs/GitTab.tsx', REGISTRY] },
  Gauge: { story: 'performance', files: ['components/settings/AppSettingsPanel.tsx', 'components/settings/tabs/PerformanceTab.tsx'] },
  Undo2: {
    story: 'puts a change back',
    files: ['components/browser/annotations/AnnotationBar.tsx', 'components/dialogs/task-detail/changes/FileTreePanel.tsx', 'components/settings/tabs/DesignGuideDialog.tsx'],
  },
  Braces: { story: 'template variables', files: ['components/TemplateVariablePicker.tsx'] },
  Share2: {
    story: 'an artifact published to the web: Publish, and the mark on what is published',
    files: ['components/artifacts/ArtifactsChip.tsx', 'components/artifacts/view/ArtifactPublishButton.tsx', 'components/artifacts/view/ArtifactVersionMenu.tsx'],
  },
  Wallpaper: {
    story: 'the Artifacts view, its settings, and the Design agents that draw for it',
    files: [
      'components/artifacts/ArtifactsChip.tsx',
      'components/artifacts/view/ArtifactsOverview.tsx',
      'components/dialogs/task-detail/ArtifactsHeaderButton.tsx',
      'components/dialogs/task-detail/TaskDetailHeader.tsx',
      'components/settings/AppSettingsPanel.tsx',
      'components/stats/DesignAgentsCard.tsx',
    ],
  },
  Tag: { story: 'task labels', files: ['components/dialogs/board-manager/ConditionList.tsx'] },
  LineSquiggle: { story: 'draw a mark by hand', files: ['components/artifacts/view/ArtifactToolbar.tsx'] },
  SquareMousePointer: { story: 'pick one element on a page', files: ['components/artifacts/view/ArtifactToolbar.tsx', 'components/browser/annotations/AnnotationComposer.tsx'] },
  Square: { story: 'maximize a window', files: ['components/layout/TitleBar.tsx', 'pop-out/PopOutWindowControls.tsx'] },
  AppWindow: {
    story: 'an app window',
    files: [
      'components/dialogs/task-detail/changes/FileTreePanel.tsx',
      'components/dialogs/task-detail/completed/CompletedChangesTab.tsx',
      'components/settings/tabs/BehaviorTab.tsx',
      'components/settings/tabs/HotkeysTab.tsx',
    ],
  },
  Folder: {
    story: 'a project or a folder on disk',
    files: [
      'components/DescriptionMentionMenu.tsx',
      'components/dialogs/AddProjectDialogs.tsx',
      'components/dialogs/task-detail/changes/BranchContextParts.tsx',
      'components/layout/AppRail.tsx',
      'components/shell-pane/ShellPane.tsx',
      'components/sidebar/ProjectSidebar.tsx',
      'components/sidebar/project-sidebar/ProjectContextMenu.tsx',
      // The open workflow's first crumb, the project's board it goes back to.
      'components/workflows/WorkflowBreadcrumb.tsx',
      'components/workflows/WorkflowStrip.tsx',
    ],
  },
  Clock: {
    story: 'waiting, or a point in time',
    files: [
      'components/IconBadge.tsx',
      'components/board/ActivityCellContent.tsx',
      'components/board/task-card-view.tsx',
      'components/dialogs/board-manager/automation-icons.tsx',
      'components/dialogs/task-detail/TaskDetailHeader.tsx',
      'components/dialogs/task-detail/changes/ChangesPullRequestSection.tsx',
      'components/dialogs/task-detail/completed/SummaryTab.tsx',
      'components/terminal/rate-limit-meter.tsx',
      'lib/pr-state.ts',
    ],
  },
  SquareKanban: {
    story: 'a board',
    files: [
      'components/asana/AsanaSetupDialog.tsx',
      'components/backlog/import-providers.tsx',
      'components/board/MoveToRows.tsx',
      'components/dialogs/NewTaskDialog.tsx',
      'components/settings/AppSettingsPanel.tsx',
      'components/settings/tabs/BoardTab.tsx',
      'components/sidebar/project-sidebar/ProjectContextMenu.tsx',
      'components/sidebar/project-sidebar/SidebarBackgroundMenu.tsx',
      'components/sidebar/project-sidebar/SidebarFooterActions.tsx',
      'components/sidebar/project-sidebar/SidebarNameDialog.tsx',
      'components/workflows/WorkflowInspector.tsx',
    ],
  },
  StickyNote: {
    story: 'a task',
    files: ['components/settings/AppSettingsPanel.tsx', 'pop-out/PopOutWindowFrame.tsx', 'pop-out/roots/PopOutTaskDetailRoot.tsx'],
  },
  Settings2: {
    story: 'the Column Manager',
    files: [
      'components/board/ColumnHeaderMenu.tsx',
      'components/board/ViewToggle.tsx',
      'components/dialogs/BoardManagerDialog.tsx',
      'components/sidebar/project-sidebar/BoardContextMenu.tsx',
      'components/sidebar/project-sidebar/ProjectContextMenu.tsx',
    ],
  },
  Columns3: { story: 'board columns', files: ['components/board/ViewToggle.tsx', 'components/dialogs/board-manager/ColumnRail.tsx'] },
  ChevronsLeft: { story: 'collapse a column', files: ['components/board/ColumnHeaderMenu.tsx'] },
  ChevronsRight: { story: 'expand a collapsed column', files: ['components/board/CollapsedLane.tsx'] },
  Wand: { story: 'lay out automatically', files: ['components/workflows/WorkflowCanvas.tsx'] },
  Recycle: { story: 'cache reads', files: ['components/stats/KpiTiles.tsx'] },
  ListCollapse: { story: 'context compactions', files: ['components/stats/KpiTiles.tsx'] },
  Bookmark: { story: 'a board profile', files: ['components/terminal/ProfilePicker.tsx'] },
  Group: { story: 'group by', files: ['components/monitor/MonitorToolbar.tsx'] },
  Hammer: {
    story: 'command shortcuts',
    files: ['components/settings/AppSettingsPanel.tsx', 'components/settings/tabs/ShortcutsTab.tsx', REGISTRY, 'utils/swimlane-icons.tsx'],
  },
  Orbit: {
    story: 'subagents',
    files: ['components/board/ActivityReasonTooltip.tsx', 'components/debug/ActivityDebugOverlay.tsx', 'components/stats/KpiTiles.tsx'],
  },
  ListOrdered: { story: 'a queue', files: ['components/dialogs/task-detail/QueuedPlaceholder.tsx', 'components/settings/tabs/PerformanceTab.tsx'] },
  Hash: { story: 'a token count', files: ['components/stats/KpiTiles.tsx', 'components/stats/StatsMetricToggle.tsx'] },
  LandPlot: { story: 'knowledge graph regions', files: ['components/knowledge-graph/KnowledgeGraphControls.tsx'] },
  Milestone: { story: 'a git tag', files: ['components/dialogs/task-detail/changes/BaseKindIcon.tsx'] },
  CircleStop: {
    story: 'stop a running process',
    files: [
      'components/browser/BrowserPane.tsx',
      'components/command-bar/CommandTerminalMenuItems.tsx',
      'components/command-bar/StopButtonIcon.tsx',
      'components/dialogs/LeftoverProcessesDialog.tsx',
      'components/dialogs/task-detail/TaskDetailHeader.tsx',
      'components/settings/tabs/GitTab.tsx',
    ],
  },
  BellDot: { story: 'an unread notification badge', files: ['components/settings/tabs/NotificationsTab.tsx'] },
  Timer: { story: 'elapsed time', files: ['components/artifacts/view/ArtifactAgentDrawer.tsx', 'components/terminal/ContextBar.tsx', 'components/workflows/WorkflowsListBody.tsx'] },
  Hourglass: { story: 'agent active time', files: ['components/stats/KpiTiles.tsx', 'components/terminal/ContextBar.tsx'] },
  Feather: {
    story: 'saved prompts',
    files: [
      'components/board/PromptsMenu.tsx',
      'components/dialogs/task-detail/TaskDetailHeader.tsx',
      'components/settings/AppSettingsPanel.tsx',
      'components/settings/tabs/BoardPromptsTab.tsx',
    ],
  },
  CopyPlus: {
    story: 'duplicate a board, a saved prompt or a shortcut',
    files: [
      'components/settings/saved-list.tsx',
      'components/sidebar/project-sidebar/BoardContextMenu.tsx',
      'components/sidebar/project-sidebar/ProjectContextMenu.tsx',
      'components/sidebar/project-sidebar/SidebarNameDialog.tsx',
    ],
  },
};

/** A glyph that reads as another one, so it is held to that icon's story. */
const LOOK_ALIKES: Readonly<Record<string, string>> = {
  CircleGauge: 'Gauge',
};

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return /\.tsx?$/.test(entry.name) ? [fullPath] : [];
  });
}

/** The storied icons one file's text imports from lucide-react, look-alikes folded into their icon. */
function storiedIconImports(source: string): string[] {
  const found = new Set<string>();
  const importPattern = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]lucide-react['"]/g;
  for (const match of source.matchAll(importPattern)) {
    for (const specifier of match[1].split(',')) {
      const imported = specifier.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
      // lucide exports each icon under its own name and the Icon and Lucide aliases.
      const base = imported.replace(/^Lucide/, '').replace(/Icon$/, '');
      const storied = LOOK_ALIKES[base] ?? base;
      if (storied in ICON_STORIES) found.add(storied);
    }
  }
  return [...found].sort();
}

describe('one icon, one story', () => {
  it('the detector reads plain, aliased, type and look-alike imports, and skips unstoried icons', () => {
    expect(storiedIconImports("import { Zap, Plus } from 'lucide-react';")).toEqual(['Zap']);
    expect(storiedIconImports("import { Layers as Stack } from 'lucide-react';")).toEqual(['Layers']);
    expect(storiedIconImports("import { type LucideTimer, HashIcon } from 'lucide-react';")).toEqual(['Hash', 'Timer']);
    expect(storiedIconImports("import { CircleGauge } from 'lucide-react';")).toEqual(['Gauge']);
    expect(storiedIconImports("import {\n  Zap,\n  Plus,\n} from 'lucide-react';")).toEqual(['Zap']);
    expect(storiedIconImports("import { Zap } from 'lucide-react';\nimport { Timer } from 'lucide-react';")).toEqual(['Timer', 'Zap']);
    expect(storiedIconImports("import { Plus, X } from 'lucide-react';")).toEqual([]);
    expect(storiedIconImports("import { Zap } from './somewhere-else';")).toEqual([]);
  });

  it('every storied icon is used only by the files its story lists, and by each of them', () => {
    const files = sourceFiles(rendererRoot);
    expect(files.length).toBeGreaterThan(100);
    const usedBy = new Map<string, string[]>();
    for (const file of files) {
      const relative = path.relative(rendererRoot, file).split(path.sep).join('/');
      for (const icon of storiedIconImports(fs.readFileSync(file, 'utf8'))) {
        usedBy.set(icon, [...(usedBy.get(icon) ?? []), relative]);
      }
    }
    const problems: string[] = [];
    for (const [icon, { story, files: allowed }] of Object.entries(ICON_STORIES)) {
      const actual = usedBy.get(icon) ?? [];
      for (const file of actual) {
        if (!allowed.includes(file)) problems.push(`${file} uses ${icon}, which means ${story}`);
      }
      for (const file of allowed) {
        if (!actual.includes(file)) problems.push(`${icon} is listed for ${file}, which no longer imports it`);
      }
    }
    expect(
      problems,
      'Pick another lucide glyph, or add the file to the icon\'s list when it really tells the same story (ui-conventions.md, One icon, one story)',
    ).toEqual([]);
  });
});
