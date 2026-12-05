import type { ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../stores/board-store';
import { useProjectStore } from '../../stores/project-store';
import { useConfigStore } from '../../stores/config-store';
import { useAgentCapabilityResolution } from '../../hooks/useAgentCapabilityResolution';
import { useModelAliases, useModelContextWindows, useModelDisplayNames } from '../../hooks/useKnownModels';
import { DEFAULT_AGENT, DEFAULT_PERMISSIONS, getPermissionLabel } from '../../../shared/types';
import type { BoardProfile, PermissionMode, Project, Swimlane, TaskRunMode } from '../../../shared/types';
import { modelRowLabel } from '../../utils/format-tokens';
import { ModelCombobox } from './ModelCombobox';
import { Combobox } from './Combobox';
import { Field, FIELD_SELECT_CLASS } from '../Field';
import { Select } from '../settings/shared';
import { Tooltip } from '../Tooltip';

interface AdvancedOverridesSectionProps {
  /** Destination/current swimlane ID. Used to resolve the fallback agent (column.agent_override > project default) for capability lookup. */
  swimlaneId: string;
  /**
   * Which branch is live. Owned by the host dialog (and persisted as
   * `Task.run_mode`) rather than held here, so the choice survives a save and
   * participates in the host's dirty check.
   */
  runMode: TaskRunMode;
  setRunMode: (value: TaskRunMode) => void;
  agentOverride: string;
  setAgentOverride: (value: string) => void;
  modelOverride: string;
  setModelOverride: (value: string) => void;
  effortOverride: string;
  setEffortOverride: (value: string) => void;
  permissionOverride: string;
  setPermissionOverride: (value: string) => void;
  /** Board Profile this task rides, or null for Default (the columns' own settings). */
  profileId: string | null;
  setProfileId: (value: string | null) => void;
  /**
   * The board the task goes on, when the host names it: a workflow's planned
   * task, which may go on another project's board. Its project, its column and
   * its profiles stand in for the open board's. Omitted, the open board's,
   * with the column `swimlaneId` names.
   */
  board?: AdvancedOverridesBoard;
}

/** A board's facts as this section reads them (see `useTaskBoardFacts`). */
export interface AdvancedOverridesBoard {
  /** For its default agent, model and effort, and the agent pencil's settings. */
  project: Project | null;
  /** The column the task's inherited values come from (its To Do column). */
  lane: Swimlane | null;
  boardProfiles: BoardProfile[];
  /** The project's default permission mode, under the column's. */
  permissionMode: PermissionMode;
  /** The open board, whose profiles the Board Manager edits. */
  isOpenBoard: boolean;
  /** Its profiles have not arrived yet. */
  loading: boolean;
}

interface EditPencilButtonProps {
  onClick: () => void;
  /** Both the button's tip and its accessible name. */
  label: string;
  testId: string;
  disabled?: boolean;
}

/**
 * The bordered pencil that sits to the right of a field and routes to wherever
 * that field's defaults are authored. Both rows of this section carry one, and
 * they must land at IDENTICAL geometry so the column of pencils reads as one
 * affordance rather than two lookalikes. One component is what guarantees that;
 * two copies of the same class string only promise it in a comment.
 *
 * Sized to an explicit 34px square rather than padding around the icon: it sits
 * in an `items-center` row beside a Select and a Combobox, both of which are the
 * dialog's 34px control height (see FIELD_CONTROL_CLASS), and the previous
 * `p-1.5` left it 28px - visibly short against its own neighbour.
 */
function EditPencilButton({ onClick, label, testId, disabled = false }: EditPencilButtonProps) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        className="inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded border border-edge-input text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent disabled:hover:text-fg-muted"
        data-testid={testId}
      >
        <Pencil size={14} />
      </button>
    </Tooltip>
  );
}

/**
 * The "how this task runs" section, shared between New Task creation
 * (`NewTaskDialog`) and existing-task edit (`TaskDetailEditForm`).
 *
 * It offers ONE either/or choice, rendered as two selectable cards:
 *   - **Column Settings** - the task's agent, model, and effort come from each
 *     column it moves through. Nothing is pinned. A Profile picker INSIDE this
 *     branch chooses which set of column settings applies: Default (the board as
 *     configured) or a named Board Profile's alternate ladder.
 *   - **Agent Override** - one agent / model / effort / permission pinned for
 *     the task's whole life, ignoring every column.
 *
 * The branch is named for the MECHANISM, not for the picker inside it: the
 * mechanism is the board's column configuration, and a Profile is one variant of
 * it. Labelling the branch "Profile" implied the Default path was a profile too,
 * which it is not.
 *
 * The two were previously stacked as separate controls (a Profile select, then
 * an "Agent Override" disclosure) and read as two independent settings rather
 * than as alternatives. They are mutually exclusive at the storage layer
 * (`applyProfileExclusivity` in `task-repository.ts`), so the affordance has to
 * say so: picking one branch clears the other's fields here, exactly as the
 * repository would on write.
 *
 * The mode is explicit state, NOT derived from "are any fields set" - and it is
 * PERSISTED (`Task.run_mode`), not just held for the life of one mount. A user
 * who selects Agent Override and picks no value would otherwise snap straight
 * back to the Column Settings branch: within a mount while typing, and across a
 * save, because "override, everything inherited" and "column settings" store an
 * identical set of nulls.
 *
 * Resolution + locking contract (Agent Override branch):
 *   - The inherit state (empty string) shows the concrete value it resolves
 *     to today as a MUTED placeholder (the bare value, no "Inherit (...)"
 *     framing, no clear-X) - the muted weight alone signals "inherited, not
 *     pinned". A concrete pick renders at full weight with a clear-X.
 *     Leaving a field on inherit stores no override, so a later
 *     column/project-default change still applies - until the lock fires (see
 *     below). Applies to all four fields (Agent/Model/Effort/Permission).
 *   - A concrete pick wins over the column for the task's lifetime; column
 *     moves cannot change it (see `resolveTargetAgent` and the cross-agent
 *     guards in `task-move.ts`). If the task has ANY of the four fields set
 *     when it LEAVES TO DO, or spawns for the very first time ever, the other
 *     (still-inherited) fields are locked too, to exactly the values this
 *     dialog displayed - resolved against the lane the task was configured
 *     in, never the destination column
 *     (`lockAdvancedOverridesOnFirstSpawn` in `spawn-preamble.ts`). To Do is
 *     where the lock is RE-ARMED, not where pins are erased: whatever this
 *     dialog shows while the task sits there is what locks in the moment it
 *     leaves, so clearing a field in To Do makes the next move out re-resolve
 *     and re-pin it. So a value that already matched its inherited default
 *     gets locked, not silently left dynamic, and the whole Advanced tab is
 *     the task's contract from then on. One exception: a column that forces
 *     `permission_mode: 'plan'` always wins over the task's (picked or
 *     locked) permission while the task is in that column - plan mode is a
 *     genuine safety guarantee, not just an ordinary column default (see
 *     `resolveEffectivePermissionMode` in `spawn-preamble.ts`).
 *
 * Behaviour notes:
 *   - The Agent picker renders DISABLED, not hidden, when only one agent is
 *     `found`. Same reasoning as the Profile select above it: a locked field
 *     still names the agent this task will run on, and it keeps the edit
 *     pencil beside it - the card's only route to Settings > Agent, where all
 *     four of these defaults are set - in one place on every machine.
 *   - Changing the agent resets model + effort because the previous picks
 *     were valid for the previous agent's capability matrix.
 *   - The whole section is hidden when the task has nothing to override at
 *     all: no second agent to pick, no model override support, no effort
 *     levels, and no permission modes. Callers should still render this
 *     component and let it no-op via `null`.
 */
export function AdvancedOverridesSection({
  swimlaneId,
  runMode,
  setRunMode,
  agentOverride,
  setAgentOverride,
  modelOverride,
  setModelOverride,
  effortOverride,
  setEffortOverride,
  permissionOverride,
  setPermissionOverride,
  profileId,
  setProfileId,
  board,
}: AdvancedOverridesSectionProps) {
  const { t } = useLingui();
  const openProject = useProjectStore((state) => state.currentProject);
  const openBoardLane = useBoardStore((state) => state.swimlanes.find((lane) => lane.id === swimlaneId));
  const openBoardProfiles = useBoardStore((state) => state.boardProfiles);
  const openBoardManager = useBoardStore((state) => state.openBoardManager);
  const openPermissionMode = useConfigStore((state) => state.config.agent.permissionMode);
  // The board the task goes on: the one the host names, else the open one.
  const currentProject = board ? board.project : openProject;
  const destinationSwimlane = board ? board.lane : openBoardLane;
  const boardProfiles = board ? board.boardProfiles : openBoardProfiles;
  const globalPermissionMode = board ? board.permissionMode : openPermissionMode;
  const profilesEditableHere = board ? board.isOpenBoard : true;
  const profilesLoading = board?.loading ?? false;
  // The three-arg PROJECT open, never a bare open-to-tab: the Agent tab's
  // Project Defaults are `scope: 'project'`, and `updateProjectOverride`
  // returns early when `projectSettingsPath` is null, so a panel opened
  // without a project path would silently drop the Permission write
  // (.claude/rules/settings-tab-scope.md).
  const openProjectSettings = useConfigStore((state) => state.openProjectSettings);
  // Effective-agent resolution for the New Task / Edit dialog: user pick
  // wins over the destination column's override, then the project default,
  // then the global default. This is the same chain `resolveTargetAgent`
  // uses in the main process - keeping them aligned avoids surprises where
  // the dialog shows one agent's capabilities and the spawn uses another.
  const fallbackAgent = destinationSwimlane?.agent_override ?? currentProject?.default_agent ?? DEFAULT_AGENT;
  const effectiveAgent = agentOverride || fallbackAgent;
  const fallbackModel = destinationSwimlane?.model_override ?? currentProject?.default_model ?? null;

  const {
    info: effectiveAgentInfo,
    models: advancedModelOptions,
    effortLevels: advancedEffortOptions,
    supportsModelOverride: showModelPicker,
    availableAgents,
    canPickAgent,
  } = useAgentCapabilityResolution(effectiveAgent, modelOverride || fallbackModel);
  const modelContextWindows = useModelContextWindows(effectiveAgent);
  const modelDisplayNames = useModelDisplayNames(effectiveAgent);
  const modelAliases = useModelAliases(effectiveAgent);
  const showEffortPicker = advancedEffortOptions.length > 0;
  const permissionOptions = effectiveAgentInfo?.permissions ?? DEFAULT_PERMISSIONS;
  const showPermissionPicker = permissionOptions.length > 0;
  // Whether this task has anything to override AT ALL. `canPickAgent` stays a
  // term in this condition even though the Agent row now always renders inside
  // the card: a permanently-locked field is not a reason to put the whole
  // either/or on screen. The condition is inert as things stand - every adapter
  // declares a non-empty `permissions` list and `DEFAULT_PERMISSIONS` backstops
  // an agent missing from the detected list, so `showPermissionPicker` is always
  // true and the `return null` below is unreachable. It holds the line for an
  // adapter that exposes no surfaces at all.
  const showAdvancedSection = canPickAgent || showModelPicker || showEffortPicker || showPermissionPicker;

  // Resolved values below the task tier - what each field would actually
  // spawn with if left on the inherit state. Shown as the BARE value in the
  // muted placeholder weight (see placeholderVariant below): the muted
  // rendering plus the absent clear-X is what distinguishes "inherited" from
  // a concrete pick, with no "Inherit (...)" text framing.
  const fallbackAgentDisplayName = availableAgents.find((entry) => entry.name === fallbackAgent)?.displayName ?? fallbackAgent;
  const fallbackModelLabel = fallbackModel ? modelRowLabel(fallbackModel, modelDisplayNames) : null;
  const fallbackEffort = destinationSwimlane?.effort_override ?? currentProject?.default_effort ?? null;
  const fallbackPermission = destinationSwimlane?.permission_mode ?? globalPermissionMode;
  const fallbackPermissionLabel = getPermissionLabel(permissionOptions, fallbackPermission);

  const agentInheritLabel = fallbackAgentDisplayName;
  // Three states, not two: `canPickAgent` is false both when exactly one agent
  // is installed AND when none has been detected at all (`agentList` starts
  // empty and fills in from an async probe, and a machine with no agent CLI
  // never fills it), so one fixed "install another" string is wrong copy in the
  // second case.
  const agentFieldTip = canPickAgent
    ? t`The agent CLI this task runs on`
    : availableAgents.length === 1
      ? t`Only one agent CLI detected - install another to choose`
      : t`No agent CLI detected yet`;
  const modelInheritLabel = fallbackModelLabel ?? t`Agent default`;
  const effortInheritLabel = fallbackEffort ?? t`Agent default`;
  const permissionInheritLabel = fallbackPermissionLabel;

  const handleAgentChange = (nextAgent: string) => {
    setAgentOverride(nextAgent);
    // Previous model/effort/permission picks were valid for the previous
    // agent's capability matrix; clear so the user re-picks from the new agent.
    setModelOverride('');
    setEffortOverride('');
    setPermissionOverride('');
  };

  if (!showAdvancedSection) return null;

  // A planned task's profile that its board no longer lists (deleted since the
  // plan set it) still shows, so the select can move off it: a disabled select
  // reading Default over a stale id would send the stale id back, which main
  // refuses (`requireProfileOnBoard`), leaving the form unable to save.
  const unlistedProfile = board !== undefined && profileId !== null && !profilesLoading
    && !boardProfiles.some((profile) => profile.id === profileId);
  const hasProfiles = boardProfiles.length > 0 || unlistedProfile;

  const selectProfileMode = () => {
    setRunMode('column_settings');
    // Exclusive with the lifetime pins - clear them here so the dialog shows the
    // same thing the repository will store (`applyProfileExclusivity`).
    setAgentOverride('');
    setModelOverride('');
    setEffortOverride('');
    setPermissionOverride('');
  };

  const selectOverrideMode = () => {
    setRunMode('agent_override');
    setProfileId(null);
  };

  /**
   * One branch of the either/or, as a selectable card: its controls live INSIDE
   * the choice, which is what makes picking one and losing the other legible at
   * a glance. Both descriptions stay visible while unselected - that is what
   * lets a user tell the branches apart without trying them.
   *
   * The header is a `role="radio"` button rather than an `<input type="radio">`
   * so the dot can be styled; the body is a SIBLING of that button, never a
   * child, because the branch's own selects and comboboxes cannot legally nest
   * inside a button.
   */
  const modeCard = (mode: TaskRunMode, label: string, description: string, testId: string, body: ReactNode) => {
    const selected = runMode === mode;
    return (
      // Selection is signalled NEUTRALLY - a fill and a slightly brighter edge -
      // with the accent confined to the dot. An accent border round the whole
      // card made this section shout over the fields above it, which it is no
      // more important than.
      //
      // Selection is carried by THREE quiet signals stacked, not one loud one:
      // the accent dot, a brighter border, and the label at full text weight
      // against a muted one on the road not taken. The fill is only a wash
      // (`/25`) on top of those.
      //
      // A full-strength `bg-surface-hover` was tried and is too much: this
      // section is no more important than the fields above it, and a solid light
      // block ran away with the bottom half of the dialog. But the fill cannot go
      // to zero either - the ORIGINAL bug here was `bg-surface-raised`, which is
      // the exact colour of the dialog body (BaseDialog), so neither state read
      // as marked at all. `surface-hover` is the right token for the wash because
      // its delta against surface-raised survives every one of the 11 themes,
      // including light, where surface (#f5f5f4) sits only 5/255 from
      // surface-raised (#fafaf9) and a `bg-surface` fill vanishes.
      <div
        className={`rounded border transition-colors ${selected
          ? 'border-edge-input bg-surface-hover/25'
          : 'border-edge hover:border-edge-input hover:bg-surface-hover/15'}`}
      >
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          onClick={mode === 'column_settings' ? selectProfileMode : selectOverrideMode}
          data-testid={testId}
          // Label and description on ONE line. Stacked, each header was ~56px and
          // the pair ate as much height as the description editor itself, which
          // inverted the importance hierarchy of a dialog whose job is writing a
          // task. Both descriptions still render while unselected - that is what
          // lets a user tell the branches apart without trying them - they just
          // sit beside their label instead of under it.
          className="w-full flex items-center gap-2.5 px-4 py-2 text-left cursor-pointer"
        >
          <span
            className={`h-3.5 w-3.5 shrink-0 rounded-full border flex items-center justify-center transition-colors ${
              selected ? 'border-accent' : 'border-edge-input'
            }`}
          >
            {selected && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
          </span>
          {/* The label's own weight is part of the selection signal: full text
              colour on the live branch, muted on the other. That does more work
              than fill can without adding any visual mass. */}
          <span className={`text-xs shrink-0 ${selected ? 'text-fg' : 'text-fg-secondary'}`}>{label}</span>
          {/* Both strings fit side by side at the task-detail window's 650px
              minimum width in English. A longer language, or the window at the
              900px app floor, wraps the description beside its label rather than
              cutting off the half that says what the option does.

              One colour for both states, not a selected/unselected pair. This
              line explains what the option DOES, so it has to be readable in
              either state - and the dim halves of the old pair were `fg-faint`
              (2.52:1 on this fill) and `fg-disabled` (1.58:1), far below AA. The
              selection signal is carried by the dot, the border, and the label's
              own step from `fg-secondary` to `fg`, which is plenty without
              making the explanation illegible. */}
          <span className="text-xs min-w-0 text-fg-tertiary">{description}</span>
        </button>
        {/* pl-10 aligns the body with the card's LABEL, not its dot: the header's
            px-4 (16) + dot (14) + gap-2.5 (10).
            The other three sides are the card's frame, and it is deliberately
            looser than the form's own space-y-3 (12) rhythm: a bordered card
            holding bordered controls needs more clearance than a bare labelled
            field does. pt-2 (8) against the header's py-2 (8) bottom padding puts
            16px between the header row and the first control, matching what the
            two-line header used to leave. pr-4 and pb-4 keep the fields off the
            card's edge - at the previous 12px the bottom-right corner was the
            tightest point on the whole card, with the body indented 36px on the
            left but running to within 12px of the border on the right. */}
        {selected && <div className="pl-10 pr-4 pt-2 pb-4">{body}</div>}
      </div>
    );
  };

  return (
    <>
      {/* No divider, no heading, and no margin of its own. Everything higher in
          the dialog (priority, labels, branch) is a bare labelled field, so the
          bordered cards already read as a different KIND of control - a rule and
          a heading were two more separators restating what the borders say on
          their own. Spacing likewise comes from the form's `space-y-3`: an extra
          top margin here stacked on top of it and left this the one gap in the
          dialog that did not match the rest. The group's accessible name
          survives as `aria-label`. */}
      <div
        className="space-y-2"
        role="radiogroup"
        aria-label={t`How this task runs`}
        data-testid="task-run-mode"
      >
        {/* Named for the MECHANISM, not for the picker inside it. The mechanism
            is the board's column configuration; a Profile is one variant of those
            settings, so "Profile" belongs on the select, not on the branch. The
            Default path is not a profile at all - it is the columns as they are
            configured - and labelling the branch "Profile" made it read as
            though it were. */}
        {modeCard(
          'column_settings',
          t`Column Settings`,
          t`Each column applies its own settings as the task moves.`,
          'task-run-mode-profile',
          <div className="flex items-center gap-2" data-testid="task-profile-row">
            {/* No visible "Profile" label: inside a card headed "Column Settings"
                the only thing a dropdown could be selecting IS which set of them,
                so the word cost a row (stacked) or a chunk of the field's width
                (inline) to say what the card already said. The accessible name
                still exists via aria-label - this drops the pixels, not the
                semantics.
                With only Default it renders DISABLED rather than hidden: it shows
                the concept exists and that Default is what this task will use. */}
            {/* Select spreads its props onto the native select, so the tip lands there. */}
            <Tooltip
              label={hasProfiles
                ? t`An alternate set of per-column agent, model, and effort settings`
                : t`No profiles yet - create one in Edit Columns`}
            >
              <Select
                value={profileId ?? ''}
                disabled={!hasProfiles}
                aria-label={t`Profile`}
                onChange={(event) => setProfileId(event.target.value || null)}
                className={FIELD_SELECT_CLASS}
                wrapperClassName="relative flex-1 min-w-0"
                data-testid="task-profile-select"
              >
                <option value="">{t({ message: 'Default', context: 'profile option' })}</option>
                {boardProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>{profile.name}</option>
                ))}
                {unlistedProfile && <option value={profileId ?? ''}>{t`Removed profile`}</option>}
              </Select>
            </Tooltip>
            {/* An affordance where a line of instructions used to be. It is the
                only route to authoring from here, so it stays visible whether or
                not profiles exist - "create the first one" and "retune an
                existing one" are the same trip. Pencil matches the board's own
                edit-column button. */}
            <EditPencilButton
              onClick={() => openBoardManager()}
              label={profilesEditableHere ? t`Edit profiles in Edit Columns` : t`Open that board to edit its profiles`}
              testId="task-profile-edit"
              disabled={!profilesEditableHere}
            />
          </div>,
        )}

        {modeCard(
          'agent_override',
          t`Agent Override`,
            // Declarative like the rest of the dialog, and parallel with the
            // other card on the axis that matters: "as the task moves" against
            // "for the whole task".
            t`Pinned for the whole task, ignoring column settings.`,
            'task-advanced-toggle',
            // space-y-3 matches the form these cards sit in (NewTaskDialog /
            // TaskDetailEditForm). On space-y-2 the override fields stacked
            // tighter than the plain labelled fields above them, so the card
            // read as denser than the dialog even though it holds more. The
            // radiogroup's own space-y-2 stays tighter on purpose: that gap is
            // what makes the two cards read as one either/or.
            <div className="space-y-3" data-testid="task-advanced-section">
            {/* Disabled rather than hidden with a single agent installed, the
                same call the Profile select makes above: the field still names
                what this task will run on, and the pencil beside it stays put
                on every machine instead of moving row to row. The tip sits on
                this wrapper rather than on the Combobox: the pencil's own tip is
                the inner trigger and wins while the pointer is on the button, so
                both read correctly with no prop added to a shared control. */}
            <Tooltip label={agentFieldTip}>
              <div data-testid="task-agent-field">
                <Field label={t`Agent`}>
                  <div className="flex items-center gap-2">
                    <Combobox
                      value={agentOverride}
                      onChange={handleAgentChange}
                      options={availableAgents.map((entry) => ({ value: entry.name, label: entry.displayName ?? entry.name }))}
                      placeholder={agentInheritLabel}
                      placeholderVariant="muted"
                      disabled={!canPickAgent}
                      className="flex-1 min-w-0"
                      testId="task-agent-override"
                    />
                    {/* The card's only route to where all four of these fields get
                        their defaults, and the same component as the profile pencil
                        opposite it, so the two cannot drift apart. Project-scoped
                        open (see openProjectSettings above). `WindowLayer` mounts
                        OUTSIDE AppLayout's `currentProject` gate, so an edit form can
                        outlive its project; disabling on that rather than no-opping
                        in the handler keeps the button from looking live when the
                        click would do nothing. */}
                    <EditPencilButton
                      onClick={() => currentProject && openProjectSettings(currentProject.path, currentProject.name, 'agent')}
                      label={t`Edit agent defaults in Settings`}
                      testId="task-agent-edit"
                      disabled={!currentProject}
                    />
                  </div>
                </Field>
              </div>
            </Tooltip>
            {(showModelPicker || showEffortPicker) && (
              <div className="flex gap-3">
                {showModelPicker && (
                  <Field label={t`Model`} className="flex-1 min-w-0">
                    <ModelCombobox
                      value={modelOverride}
                      onChange={setModelOverride}
                      availableModels={advancedModelOptions}
                      placeholder={modelInheritLabel}
                      placeholderVariant="muted"
                      testId="task-model-override"
                      onOpen={() => useConfigStore.getState().rescanModels()}
                      contextWindows={modelContextWindows}
                      modelDisplayNames={modelDisplayNames}
                      modelAliases={modelAliases}
                    />
                  </Field>
                )}
                {showEffortPicker && (
                  <Field label={t`Effort`} className="flex-1 min-w-0">
                    <Combobox
                      value={effortOverride}
                      onChange={setEffortOverride}
                      options={advancedEffortOptions.map((level) => ({ value: level, label: level }))}
                      placeholder={effortInheritLabel}
                      placeholderVariant="muted"
                      testId="task-effort-override"
                    />
                  </Field>
                )}
              </div>
            )}
            {showPermissionPicker && (
              <Field label={t`Permission`}>
                <Combobox
                  value={permissionOverride}
                  onChange={setPermissionOverride}
                  options={permissionOptions.map((entry) => ({ value: entry.mode, label: entry.label }))}
                  placeholder={permissionInheritLabel}
                  placeholderVariant="muted"
                  testId="task-permission-override"
                />
              </Field>
            )}
          </div>,
        )}
      </div>
    </>
  );
}
