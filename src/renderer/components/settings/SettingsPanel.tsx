import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { Select, SettingsPanelShell } from './shared';
import type { SettingsContentProps } from './shared';
import { SettingsSearchProvider, computeSearchResults } from './settings-search';
import { APP_TABS, GLOBAL_ONLY_TABS, SettingsContent } from './AppSettingsPanel';
import { SETTINGS_REGISTRY } from './settings-registry';

/**
 * Unified settings panel. Shows every Project + System tab when a project is
 * open, or only the System-category tabs when none is selected. No scope
 * toggle; each setting saves to the correct target based on its tab's
 * category (see settings-tabs.ts and .claude/rules/settings-tab-scope.md).
 */
export function SettingsPanel() {
  const setSettingsOpen = useConfigStore((state) => state.setSettingsOpen);
  const projectSettingsPath = useConfigStore((state) => state.projectSettingsPath);
  const openProjectSettings = useConfigStore((state) => state.openProjectSettings);
  const currentProject = useProjectStore((state) => state.currentProject);
  const projects = useProjectStore((state) => state.projects);
  const loadAgentList = useConfigStore((state) => state.loadAgentList);
  const clearProjectSettingsTarget = useConfigStore((state) => state.clearProjectSettingsTarget);
  const projectsHydrated = useProjectStore((state) => state.hydrated);

  // The project this panel edits can be removed while it is open (deleting an SSH host removes
  // its projects). Its path then names nothing: the project tabs would stay listed over the
  // removed project's overrides while the app paints the global config. Only a target that was
  // a project row and then stopped being one is dropped. A target that never matched a row stays,
  // and the tabs say so (`settings-project-target.spec.ts`). Hydration gates it so the empty list
  // before the first load never reads as "removed".
  const registeredTargetPathRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectsHydrated || !projectSettingsPath) {
      registeredTargetPathRef.current = null;
      return;
    }
    if (projects.some((project) => project.path === projectSettingsPath)) {
      registeredTargetPathRef.current = projectSettingsPath;
      return;
    }
    if (registeredTargetPathRef.current === projectSettingsPath) {
      registeredTargetPathRef.current = null;
      clearProjectSettingsTarget();
    }
  }, [projectsHydrated, projectSettingsPath, projects, clearProjectSettingsTarget]);

  // Determine if we have a project context (either from sidebar gear icon or current project)
  const hasProject = Boolean(projectSettingsPath || currentProject);

  // Show all tabs when a project is available, otherwise only shared tabs
  const tabs = hasProject ? APP_TABS : GLOBAL_ONLY_TABS;

  // Filter registry to match visible tabs
  const registry = useMemo(() => {
    const visibleTabIds = new Set(tabs.map((tab) => tab.id));
    return SETTINGS_REGISTRY.filter((setting) => visibleTabIds.has(setting.tabId));
  }, [tabs]);

  const setLastSettingsTab = useConfigStore((state) => state.setLastSettingsTab);
  const [shells, setShells] = useState<Array<{ name: string; path: string }>>([]);
  const [fonts, setFonts] = useState<string[]>([]);
  const [selectedTab, setActiveTab] = useState(() => {
    const state = useConfigStore.getState();
    // An explicit open-to-tab (sidebar) wins; otherwise resume the last viewed
    // tab so closing and reopening returns to the same section.
    if (state.projectSettingsInitialTab) return state.projectSettingsInitialTab;
    if (state.lastSettingsTab) return state.lastSettingsTab;
    return hasProject ? 'general' : tabs[0].id;
  });
  // Clamped to the tabs on offer, which change when a project opens or closes:
  // a derivation rather than an effect writing the selection back, so the
  // panel never paints a tab that is no longer listed.
  const activeTab = tabs.some((tab) => tab.id === selectedTab) ? selectedTab : tabs[0].id;
  const [searchQuery, setSearchQuery] = useState('');

  // When opening settings for a different project via sidebar gear icon, pick
  // up the initial tab if set. A render-time adjustment on the path transition
  // (React's "adjusting state when a prop changes" pattern); the initializer
  // above already covers the mount.
  const projectSettingsInitialTab = useConfigStore((state) => state.projectSettingsInitialTab);
  const [seenProjectSettingsPath, setSeenProjectSettingsPath] = useState(projectSettingsPath);
  if (projectSettingsPath !== seenProjectSettingsPath) {
    setSeenProjectSettingsPath(projectSettingsPath);
    if (projectSettingsInitialTab && tabs.some((tab) => tab.id === projectSettingsInitialTab)) {
      setActiveTab(projectSettingsInitialTab);
    }
  }

  // A caller that opens settings on a tab (`setLastSettingsTab` then
  // `setSettingsOpen(true)`: a toast's action, a dialog's settings link) while
  // the panel is already open on another tab. The initializer read the field
  // at mount only, so follow it here. The effect below writes the panel's own
  // tab back to the same field, and that echo is not a caller's request: it
  // can land after the user already picked another tab (the panel's chunk
  // loads lazily, so its first effect runs after the commit that a fast click
  // can beat). A change is followed only when the field held the tab on
  // screen before it, which is never true of an echo that trails a click.
  const lastSettingsTab = useConfigStore((state) => state.lastSettingsTab);
  const [seenLastSettingsTab, setSeenLastSettingsTab] = useState(lastSettingsTab);
  if (lastSettingsTab !== seenLastSettingsTab) {
    setSeenLastSettingsTab(lastSettingsTab);
    const fieldHeldShownTab = seenLastSettingsTab === activeTab;
    if (fieldHeldShownTab && lastSettingsTab && lastSettingsTab !== selectedTab && tabs.some((tab) => tab.id === lastSettingsTab)) {
      setActiveTab(lastSettingsTab);
    }
  }

  // Give the panel a target whenever a project is open. `setSettingsOpen(true)`
  // (the Performance toast, the Changes kebab, the Knowledge Graph, the queued
  // placeholder) opens with no path. Project tabs still render through the
  // `currentProject` fallback above, but no overrides load and every overrides
  // edit is dropped as the no-project no-op. No initial tab, so each caller keeps the
  // tab it set. The guard reads live store state because an effect that ran
  // during a close would reopen the panel, and StrictMode's double mount would
  // seed twice. Seeded here, not in setSettingsOpen, because that needs
  // config-store to import project-store, which closes an import cycle.
  //
  // A current project the list no longer holds is on its way out (removing its SSH host hides it,
  // and the list reload can land before the current-project reload). Seeding from it would point
  // the panel back at the project just dropped above, and the project tabs would stay over a
  // project that is gone.
  useEffect(() => {
    const state = useConfigStore.getState();
    if (!state.settingsOpen || state.projectSettingsPath || !currentProject) return;
    if (projectsHydrated && !projects.some((project) => project.id === currentProject.id)) return;
    openProjectSettings(currentProject.path, currentProject.name);
  }, [projectSettingsPath, currentProject, projects, projectsHydrated, openProjectSettings]);

  // Remember the active tab (including clamps to a valid tab) so the next open
  // resumes here. Reads back via the initializer above.
  useEffect(() => {
    setLastSettingsTab(activeTab);
  }, [activeTab, setLastSettingsTab]);

  // Adoption signal, on mount so every open path counts (gear icon,
  // openProjectSettings, keybinding); main dedups to once per day.
  useEffect(() => {
    window.electronAPI?.analytics?.trackFeatureUsed('settings');
  }, []);

  useEffect(() => {
    // report-ok: main's IPC wrap reports a handler's rejection, and the shell list stays as it was.
    window.electronAPI.shell.getAvailable().then(setShells).catch(() => {});
    // report-ok: main's IPC wrap reports a handler's rejection, and the font list stays as it was.
    window.electronAPI.font.getAvailable().then(setFonts).catch(() => {});
    // The store already holds the agent inventory from app bootstrap (App.tsx),
    // so opening Settings does not need to re-probe - only fetch when the store
    // is empty (e.g. opened before bootstrap settled). The Agent tab's re-detect
    // button is the explicit fresh path.
    const { agentList } = useConfigStore.getState();
    if (agentList.length === 0) loadAgentList();
  }, [loadAgentList]);

  // Search computation
  const searchResults = useMemo(
    () => computeSearchResults(searchQuery, registry),
    [searchQuery, registry],
  );
  const isSearching = searchQuery.trim().length > 0;

  /** When clearing search, if results were in exactly one tab, switch to it. */
  const handleSearchChange = useCallback((query: string) => {
    if (!query && searchQuery) {
      const tabsWithMatches = Array.from(searchResults.tabMatchCounts.keys());
      if (tabsWithMatches.length === 1) {
        setActiveTab(tabsWithMatches[0]);
      }
    }
    setSearchQuery(query);
  }, [searchQuery, searchResults.tabMatchCounts]);

  /** Ordered list of tabs that have search matches. */
  const matchingTabs = useMemo(() => {
    if (!isSearching) return [];
    return tabs.filter((tab) => (searchResults.tabMatchCounts.get(tab.id) || 0) > 0);
  }, [isSearching, searchResults.tabMatchCounts, tabs]);

  /** Clear search and navigate to a specific tab. */
  const navigateToTab = useCallback((tabId: string) => {
    setSearchQuery('');
    setActiveTab(tabId);
  }, []);

  const handleClose = useCallback(() => {
    setSettingsOpen(false);
  }, [setSettingsOpen]);

  const contentProps: SettingsContentProps = {
    activeTab,
    isSearching,
    searchQuery,
    matchingTabs,
    navigateToTab,
    shells,
    fonts,
  };

  // Project switcher dropdown: shown when projects exist, allows switching
  // which project's settings are being edited.
  const activeProjectPath = projectSettingsPath || currentProject?.path;
  const projectSwitcher = projects.length > 0 ? (
    <Select
      value={activeProjectPath || ''}
      onChange={(event) => {
        const selectedProject = projects.find((project) => project.path === event.target.value);
        if (selectedProject) {
          openProjectSettings(selectedProject.path, selectedProject.name);
        }
      }}
      data-testid="settings-project-switcher"
      className="appearance-none bg-surface-hover border border-edge-input rounded pl-7 pr-7 py-1 text-sm text-fg-secondary cursor-pointer hover:border-edge-hover focus:outline-none focus:border-accent max-w-[200px] truncate"
      leadingIcon={<FolderOpen size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted pointer-events-none" />}
      chevronSize={14}
      chevronClassName="right-2"
    >
      {projects.map((project) => (
        <option key={project.id} value={project.path}>{project.name}</option>
      ))}
    </Select>
  ) : null;

  return (
    <SettingsPanelShell
      onClose={handleClose}
      projectSwitcher={projectSwitcher}
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      searchQuery={searchQuery}
      onSearchChange={handleSearchChange}
      tabMatchCounts={searchResults.tabMatchCounts}
      isSearching={isSearching}
    >
      <SettingsSearchProvider query={searchQuery} matchingIds={searchResults.matchingIds}>
        <SettingsContent {...contentProps} />
      </SettingsSearchProvider>
    </SettingsPanelShell>
  );
}
