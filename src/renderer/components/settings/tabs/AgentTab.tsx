import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Check, CircleExclamationPoint, Copy, RefreshCw, SquareTerminal } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useConfigStore } from '../../../stores/config-store';
import { useProjectStore } from '../../../stores/project-store';
import type { AgentDetectionInfo, AgentPermissionEntry, AppConfig, PermissionMode } from '../../../../shared/types';
import { DEFAULT_PERMISSIONS, DEFAULT_AGENT, getAgentDefaultPermission } from '../../../../shared/types';
import { agentDisplayName, agentLoginCommand } from '../../../utils/agent-display-name';
import { useAgentCapabilityResolution } from '../../../hooks/useAgentCapabilityResolution';
import { useModelAliases, useModelContextWindows, useModelDisplayNames } from '../../../hooks/useKnownModels';
import { ModelCombobox } from '../../dialogs/ModelCombobox';
import { Combobox } from '../../dialogs/Combobox';
import { Tooltip } from '../../Tooltip';
import { INPUT_CLASS, ReportedError, useScopedUpdate } from '../shared';
import { SettingsCard, CardRow } from '../settings-card';
import { settingProps } from '../settings-registry';
import { useSettingsProject } from '../use-settings-project';
import { AgentExecutionFields } from './agent-execution-fields';
import { AgentLaunchOptionFields } from './agent-launch-option-fields';

/** "A", "A and B", "A, B and C". */
function joinNames(names: string[], conjunction: string): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} ${conjunction} ${names[names.length - 1]}`;
}

export function AgentTab({ config, globalConfig, agentList }: {
  config: AppConfig;
  globalConfig: AppConfig;
  agentList: AgentDetectionInfo[];
}) {
  const { t } = useLingui();
  const updateProject = useScopedUpdate('project');
  // The project the panel is editing (the switcher's pick), which is the one
  // `updateProject` writes to. Not `currentProject`, the board's project.
  const project = useSettingsProject();
  const setDefaultAgent = useProjectStore((state) => state.setDefaultAgent);
  const setDefaultModel = useProjectStore((state) => state.setDefaultModel);
  const setDefaultEffort = useProjectStore((state) => state.setDefaultEffort);
  const refreshAgentList = useConfigStore((state) => state.loadAgentList);
  const currentProjectPath = useProjectStore((state) => state.currentProject?.path ?? null);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedAgent, setCopiedAgent] = useState<string | null>(null);
  const copyTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  // CLI paths are per project, and the store's list is detected against the open
  // project's. While the panel edits another project, this tab fetches that
  // project's own, so a path's status matches the project it was typed for.
  const [editedProjectAgentList, setEditedProjectAgentList] = useState<{ projectPath: string; agents: AgentDetectionInfo[] } | null>(null);
  const [agentListRefreshCount, setAgentListRefreshCount] = useState(0);
  const editedProjectPath = project?.path ?? null;
  const editingOtherProject = editedProjectPath !== null && editedProjectPath !== currentProjectPath;
  const editedCliPaths = config.agent.cliPaths;
  useEffect(() => {
    if (!editingOtherProject || !editedProjectPath) return undefined;
    let cancelled = false;
    window.electronAPI.agents.list(false, editedProjectPath)
      .then((agents) => {
        if (!cancelled) setEditedProjectAgentList({ projectPath: editedProjectPath, agents });
      })
      .catch(() => {
        // report-ok: main's IPC wrap reports a handler's rejection, and the tab keeps showing
        // the open project's list.
      });
    return () => { cancelled = true; };
    // editedCliPaths and agentListRefreshCount are refetch triggers, not read in the body.
  }, [editingOtherProject, editedProjectPath, editedCliPaths, agentListRefreshCount]);
  const shownAgentList = editingOtherProject && editedProjectAgentList?.projectPath === editedProjectPath
    ? editedProjectAgentList.agents
    : agentList;

  useEffect(() => () => {
    if (copyTimeout.current) clearTimeout(copyTimeout.current);
  }, []);

  const handleCopyLoginCommand = (agentName: string, command: string) => {
    navigator.clipboard.writeText(command).catch(() => {
      // report-ok: the OS denied the clipboard write. The copied state is left alone, and the
      // user can retry.
    });
    setCopiedAgent(agentName);
    if (copyTimeout.current) clearTimeout(copyTimeout.current);
    copyTimeout.current = setTimeout(
      () => setCopiedAgent((current) => (current === agentName ? null : current)),
      2000,
    );
  };

  const handleRefreshAgents = async () => {
    setRefreshing(true);
    const minimumDelay = new Promise((resolve) => setTimeout(resolve, 800));
    // Force a fresh probe: the user clicks this to pick up a CLI they just
    // installed or signed into, which the cached result would not reflect.
    await Promise.all([minimumDelay, refreshAgentList(true)]);
    setAgentListRefreshCount((count) => count + 1);
    setRefreshing(false);
  };

  const effectiveAgent = project?.default_agent ?? DEFAULT_AGENT;
  const agentPermissions: AgentPermissionEntry[] = shownAgentList.find((agent) => agent.name === effectiveAgent)?.permissions ?? DEFAULT_PERMISSIONS;
  const detectedAgents = useMemo(() => shownAgentList.filter((agent) => agent.found), [shownAgentList]);
  const undetectedAgents = useMemo(() => shownAgentList.filter((agent) => !agent.found), [shownAgentList]);
  const wslCapableAgentNames = useMemo(
    () => shownAgentList.filter((agent) => agent.supportsWslCli).map((agent) => agent.displayName),
    [shownAgentList],
  );
  const wslAgentList = joinNames(wslCapableAgentNames, t({ message: 'and', context: 'between agent names' }));

  const {
    models: defaultModelOptions,
    effortLevels: defaultEffortOptions,
    supportsModelOverride: showDefaultModelPicker,
  } = useAgentCapabilityResolution(effectiveAgent, project?.default_model ?? null);
  const defaultModelContextWindows = useModelContextWindows(effectiveAgent);
  const defaultModelDisplayNames = useModelDisplayNames(effectiveAgent);
  const defaultModelAliases = useModelAliases(effectiveAgent);
  const showDefaultEffortPicker = defaultEffortOptions.length > 0;

  const handleDefaultAgentChange = async (agentName: string) => {
    if (!project) return;
    await setDefaultAgent(project.id, agentName);
    // Switch to the new agent's recommended default permission mode. The path is
    // this render's, captured at the gesture. The switcher can move the panel
    // during the await above, and the mode belongs with the agent just written.
    const newDefault = getAgentDefaultPermission(shownAgentList, agentName);
    if (newDefault !== config.agent.permissionMode) {
      updateProject({ agent: { permissionMode: newDefault } }, project.path);
    }
    // Previous model/effort defaults were valid for the previous agent's
    // capability matrix; clear so the user re-picks from the new agent.
    await setDefaultModel(project.id, null);
    await setDefaultEffort(project.id, null);
  };

  const handleDefaultModelChange = async (model: string) => {
    if (!project) return;
    await setDefaultModel(project.id, model || null);
  };

  const handleDefaultEffortChange = async (effort: string) => {
    if (!project) return;
    await setDefaultEffort(project.id, effort || null);
  };

  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<Bot size={16} />}
        label={t`Project defaults`}
        description={t`The agent, model and permissions new sessions start with.`}
        searchIds={['project.defaultAgent', 'project.defaultModel', 'project.defaultEffort', 'agent.permissionMode']}
      >
      <CardRow {...settingProps('project.defaultAgent')}>
        <Combobox
          value={effectiveAgent}
          onChange={handleDefaultAgentChange}
          options={
            shownAgentList.length > 0
              ? [...detectedAgents, ...undetectedAgents].map((agent) => ({ value: agent.name, label: agent.displayName ?? agent.name }))
              : [{ value: DEFAULT_AGENT, label: agentDisplayName(DEFAULT_AGENT) }]
          }
          allowClear={false}
          disabled={!project}
          testId="project-default-agent"
        />
      </CardRow>
      {showDefaultModelPicker && (
        <CardRow {...settingProps('project.defaultModel')}>
          <ModelCombobox
            value={project?.default_model ?? ''}
            onChange={handleDefaultModelChange}
            availableModels={defaultModelOptions}
            placeholder={t`Agent default`}
            placeholderVariant="muted"
            testId="project-default-model"
            onOpen={() => useConfigStore.getState().rescanModels()}
            contextWindows={defaultModelContextWindows}
            modelDisplayNames={defaultModelDisplayNames}
            modelAliases={defaultModelAliases}
          />
        </CardRow>
      )}
      {showDefaultEffortPicker && (
        <CardRow {...settingProps('project.defaultEffort')}>
          <Combobox
            value={project?.default_effort ?? ''}
            onChange={handleDefaultEffortChange}
            options={defaultEffortOptions.map((level) => ({ value: level, label: level }))}
            placeholder={t`Agent default`}
            placeholderVariant="muted"
            testId="project-default-effort"
          />
        </CardRow>
      )}
      <CardRow {...settingProps('agent.permissionMode')}>
        <Combobox
          value={config.agent.permissionMode}
          onChange={(nextValue) => updateProject({ agent: { permissionMode: nextValue as PermissionMode } })}
          options={agentPermissions.map((entry) => ({ value: entry.mode, label: entry.label }))}
          allowClear={false}
          testId="agent-permission-mode"
        />
      </CardRow>
      </SettingsCard>

      <SettingsCard
        icon={<SquareTerminal size={16} />}
        label={t`Agent CLI`}
        description={t`Where the agent's command-line tool runs, and how it starts.`}
        searchIds={['agent.cliPaths', 'agent.executionMode', 'agent.executionServerUrl', 'agent.executionServerAuth', 'agent.executionWorkingDirectory', 'agent.launchOptions']}
      >
      {shownAgentList.filter((agent) => agent.name === effectiveAgent).map((agent) => {
        const loginCommand = agentLoginCommand(agent.name);
        const unauthenticated = agent.found && agent.authenticated === false;
        const displayName = agent.displayName;
        return (
        <Fragment key={agent.name}>
          <CardRow
            {...settingProps('agent.cliPaths')}
            label={t`${displayName} path`}
            trailing={
              agent.unsupportedTarget ? (
                // The status is the message; which agents do run from WSL is
                // the reason, so it sits in the tip rather than a line under
                // the field. An empty list holds the tip shut.
                <Tooltip label={wslCapableAgentNames.length > 0 ? t`Kangentic runs ${wslAgentList} from WSL.` : ''}>
                  <span className="text-xs flex items-center gap-1 text-attention" data-testid={`agent-cli-status-${agent.name}`}>
                    <CircleExclamationPoint size={13} /><Trans>No WSL support</Trans>
                  </span>
                </Tooltip>
              ) : unauthenticated ? (
                <span className="text-xs flex items-center gap-1 text-amber-400">
                  <CircleExclamationPoint size={13} /><Trans>Not signed in</Trans>
                </span>
              ) : (
                <span className="flex items-center gap-1.5" data-testid={`agent-cli-status-${agent.name}`}>
                  {agent.cliTarget?.kind === 'wsl' && (
                    <span className="flex-shrink-0 rounded border border-edge px-1.5 text-[11px] leading-[18px] text-fg-muted">
                      <Trans>WSL: {agent.cliTarget.distro}</Trans>
                    </span>
                  )}
                  <span className={`text-xs flex items-center gap-1 ${agent.found ? 'text-fg-faint' : 'text-red-400/70'}`}>
                    {agent.found ? (
                      <>
                        <Check size={13} className="text-green-400" />
                        {/* i18n-ok: a version number */}
                        {agent.version ? `v${agent.version.replace(/^v/, '')}` : t`Detected`}
                      </>
                    ) : agent.unsupportedOnHost ? (
                      <><CircleExclamationPoint size={13} /><Trans>Not on hosts yet</Trans></>
                    ) : agent.hostStatus === 'unknown' ? (
                      <><CircleExclamationPoint size={13} /><Trans>Not checked</Trans></>
                    ) : (
                      <><CircleExclamationPoint size={13} /><Trans>Not found</Trans></>
                    )}
                  </span>
                </span>
              )
            }
          >
            <div className="relative">
              {/* Per-keystroke, and this is the panel's most expensive field: a cliPaths
                  write re-runs agents.list() for the new path, which probes the CLI. It
                  is NOT a SettingTextInput because the re-detect button beside it
                  re-probes the PERSISTED path, so a commit-on-blur boundary would race
                  that refresh against the write the blur started. Fixing it needs the
                  commit to be awaitable, not just deferred. See SettingTextInput's
                  docblock. The path is this project's own (no scope switch): an empty
                  field auto-detects rather than falling back to another value. */}
              <input
                type="text"
                value={agent.hostId ? '' : (config.agent.cliPaths[agent.name] || '')}
                onChange={(event) => updateProject({ agent: { cliPaths: { [agent.name]: event.target.value || null } } })}
                // A remote project runs the host's own CLI, found by the host's PATH: this path is never used there.
                disabled={agent.hostId !== undefined}
                placeholder={agent.hostId ? (agent.path ?? undefined) : agent.found ? (agent.path ?? undefined) : t`Enter path manually`}
                className={`${INPUT_CLASS} pr-8 placeholder-fg-muted`}
                data-testid={`agent-cli-path-${agent.name}`}
              />
              <Tooltip label={agent.found ? t`Re-detect agent` : t`${displayName} not found - click to re-detect`}>
                <button
                  type="button"
                  onClick={handleRefreshAgents}
                  disabled={refreshing}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 transition-colors disabled:opacity-50"
                  aria-label={t`Re-detect agent`}
                >
                  <RefreshCw size={16} className={`text-fg-faint hover:text-fg-muted ${refreshing ? 'animate-spin' : ''}`} />
                </button>
              </Tooltip>
            </div>
            {/* A failure shows the error the probe hit, in its own words: no
                diagnosis and no advice. */}
            {!agent.unsupportedTarget && !agent.found && agent.detectionError ? (
              <ReportedError error={agent.detectionError} testId={`agent-cli-detail-${agent.name}`} />
            ) : null}
            {unauthenticated && loginCommand && (
              <div className="mt-1 text-xs text-amber-400/80 flex items-center gap-2">
                <span><Trans>Run <code className="font-mono">{loginCommand}</code> in your terminal to authenticate.</Trans></span>
                <button
                  type="button"
                  onClick={() => handleCopyLoginCommand(agent.name, loginCommand)}
                  className="inline-flex items-center gap-1 text-accent hover:underline cursor-pointer"
                  aria-label={t`Copy "${loginCommand}" to clipboard`}
                  data-testid={`agent-tab-copy-login-${agent.name}`}
                >
                  <Copy size={11} />{copiedAgent === agent.name ? t`Copied!` : t({ message: 'Copy', context: 'verb' })}
                </button>
              </div>
            )}
          </CardRow>
          <AgentExecutionFields agent={agent} config={config} globalConfig={globalConfig} />
          <AgentLaunchOptionFields agent={agent} globalConfig={globalConfig} />
        </Fragment>
        );
      })}
      </SettingsCard>
    </div>
  );
}
