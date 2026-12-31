/**
 * In-memory mock of window.electronAPI for headless UI testing.
 * Injected via page.addInitScript() before the React app mounts.
 * Provides full CRUD for projects, tasks, swimlanes, actions, and config
 * without any real backend.
 */
(function () {
  let projects = [];
  let projectGroups = [];
  let tasks = [];
  let swimlanes = [];
  let archivedTasks = [];
  let actions = [];
  // Column automations. Nothing is seeded: a fresh board has none, which is
  // what the app now does too (the seeded actions that used to become them were
  // each a no-op or a duplicate of the fallback spawn).
  //
  // A demo scene seeds rows through `window.__mockAutomations`, hydrated LAZILY
  // on the first `automations.list()` rather than here. The web build injects
  // the mock BEFORE demo/boot.js assigns a scene's seeds (demo/index.html names
  // the five-script order), so a module-scope read of the global would always
  // see nothing. Every other demo seed is read the same way, inside the API
  // function; `__mockBoardProfiles` below is the module-scope exception, and it
  // works only because a Playwright spec sets it via addInitScript.
  let automations = [];
  // The agents whose plans Kangentic can approve (their adapters declare
  // `supportsPlanAutoApproval`). One list for both readers: agents.list() stamps
  // it on each entry, and the workflow detail derives a workflow's value from it.
  // tests/unit/mock-agent-list-parity.test.ts pins it against the adapters.
  const PLAN_APPROVING_AGENTS = ['claude'];
  // The adapters' display names, as main's sentence names an agent that cannot
  // approve plans; matches the mock's agents.list() entries.
  const AGENT_DISPLAY_NAMES = { claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI' };
  // The display languages the mock ships when a spec seeds no
  // `window.__mockShippedLocales`: SHIPPED_LOCALES in src/shared/i18n/locales.ts,
  // so the web demo's Language picker offers what the app ships.
  // tests/unit/i18n-locales.test.ts pins it against that list.
  const DEFAULT_SHIPPED_LOCALES = ['en', 'zh-CN', 'zh-TW', 'fr', 'de', 'it', 'es', 'ja', 'ko', 'ru', 'pt-BR', 'tr', 'pl', 'cs', 'hu'];
  // KEEP IN SYNC with AUTOMATION_TRIGGERS in src/shared/automations/automation-manifest.ts:
  // the three groups, in the order a task meets them.
  const AUTOMATION_TRIGGER_ORDER = ['enter', 'turn_end', 'exit'];
  let automationsHydrated = false;
  let swimlanePatchesHydrated = false;
  // Run records. Seedable through `__mockPreConfigure` so a spec can read run
  // history (`runsForTask`) without executing anything; `runAgain` appends to it.
  let automationRuns = [];
  let automationFailureListeners = [];
  let automationInterruptedListeners = [];
  let sessions = [];
  let attachments = [];
  let backlogTasks = [];
  let activityCache = {};
  // sessionId -> ActivityReason, what sessions.getActivityReason(s) serve
  // beside activityCache's states. Seeded via __mockPreConfigure: a waiting
  // session's reason names what it waits for (`waitKind`), which picks its mark
  // (bubble, shield or envelope). Empty here, so an unseeded wait draws as one
  // of unknown kind, the production answer for an agent that does not say.
  let activityReasonCache = {};
  // sessionId -> AssistantMessageTrailEntry[] (oldest first), what
  // sessions.getMessageTrails() serves; __mockFireMessageTrail writes it too
  // so a re-sync after the push sees the same trail main would report.
  let messageTrailCache = {};
  // sessionId -> ActivityStatsSnapshot, what sessions.getActivityStats() serves
  // for the Developer tab's activity debug overlay. Seeded via
  // __mockPreConfigure; empty here, so a session with no snapshot keeps the
  // production "session unknown" answer.
  let activityStatsCache = {};
  let eventCache = {};
  let summaryCache = {};
  let currentProjectId = null;

  // Whether a task summary is written, and why not, by main's rule
  // (readTaskReport): the seeded written summary, else indexing off, else
  // summaries off (the Knowledge Graph off, or its Task summaries switch off),
  // else pending. Read when the report is asked for, so a seed that sets the
  // config after its tasks still gets the state the config says.
  function mockSummaryState(taskId) {
    if (Object.prototype.hasOwnProperty.call(memoryTaskSummaries, taskId)) return { kind: 'written', text: memoryTaskSummaries[taskId] };
    var knowledgeGraph = config.knowledgeGraph;
    if (knowledgeGraph && knowledgeGraph.indexingEnabled === false) return { kind: 'indexing-off' };
    if (!knowledgeGraph || knowledgeGraph.enabled !== true || knowledgeGraph.taskSummaries === false) return { kind: 'off' };
    return { kind: 'pending' };
  }

  // The completed task view's report, derived from a task's summary the way
  // main assembles one for a task with no column moves and no index: one run in
  // one conversation, no route, and an Agents card from the summary's own
  // tokens (no ledger), with a Design row when the summary holds Design agent
  // spend, which main counts apart from the run. What a
  // seed knows about the run beyond its summary (its agent, effort and
  // permission mode) comes from taskRunFacts.
  function buildMockTaskReport(taskId) {
    var summary = summaryCache[taskId] || null;
    var facts = taskRunFacts[taskId] || {};
    var conversations = [];
    var agents = [];
    // The totals main computes (assembleTaskReport), here over the one run: none
    // without a summary, and no ledger or background call to total.
    // No activity intervals: a derived report has none, so the run's split and
    // the totals' Active and Waiting stay null, as main's are for such a task.
    var runsTotal = { runCount: 0, runtimeMs: null, activeMs: null, waitingMs: null, costUsd: null, toolCallCount: 0, compactionCount: 0 };
    var agentsTotal = { inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCallCount: 0, costUsd: null };
    if (summary) {
      var designCostUsd = summary.designAgentCostUsd || 0;
      var run = {
        recordId: summary.sessionId,
        agent: facts.agent || 'claude',
        startedAt: summary.startedAt,
        exitCode: summary.exitCode === undefined ? null : summary.exitCode,
        model: summary.modelDisplayName || null,
        effort: facts.effort || null,
        permissionMode: facts.permissionMode || null,
        costUsd: summary.totalCostUsd - designCostUsd,
        runtimeMs: summary.durationMs,
        activeMs: null,
        waitingMs: null,
        toolCallCount: summary.toolCallCount,
        compactionCount: summary.compactionCount || 0,
        toolBreakdown: summary.toolBreakdown || [],
        columns: [],
      };
      conversations.push({
        conversationId: summary.sessionId,
        isolatedColumn: null,
        runs: [run],
      });
      runsTotal = {
        runCount: 1,
        runtimeMs: run.runtimeMs,
        activeMs: null,
        waitingMs: null,
        costUsd: run.costUsd,
        toolCallCount: run.toolCallCount,
        compactionCount: run.compactionCount,
      };
      agents.push({
        kind: 'main', model: run.model, effort: run.effort, conversationCount: 1,
        inputTokens: summary.totalInputTokens, outputTokens: summary.totalOutputTokens, cacheReadTokens: null,
        toolCallCount: run.toolCallCount, costUsd: run.costUsd,
      });
      if (designCostUsd > 0) {
        agents.push({
          kind: 'design', model: null, effort: null, conversationCount: 1,
          inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCallCount: 0, costUsd: designCostUsd,
        });
      }
      agentsTotal = {
        inputTokens: summary.totalInputTokens, outputTokens: summary.totalOutputTokens, cacheReadTokens: null,
        toolCallCount: run.toolCallCount, costUsd: summary.totalCostUsd,
      };
    }
    return {
      summary: summary,
      startedAt: summary ? summary.startedAt : null,
      endedAt: summary ? summary.exitedAt : null,
      route: [],
      activity: null,
      conversations: conversations,
      agents: agents,
      agentTokenSource: 'sessions',
      backgroundCalls: [],
      totals: {
        runs: runsTotal,
        agents: agentsTotal,
        backgroundCalls: { durationMs: null, costUsd: null, tokens: null },
      },
      knowledge: null,
      summaryState: mockSummaryState(taskId),
    };
  }
  // A row tagged with a projectId belongs to that project alone, the way each
  // project's tasks and archive live in its own DB, and an untagged row shows
  // everywhere. tasks.list and the archived lists both filter by this rule.
  function belongsToCurrentProject(row) {
    return !row.projectId || row.projectId === currentProjectId;
  }
  function visibleArchivedTasks() {
    return archivedTasks.filter(belongsToCurrentProject);
  }

  // The project sidebar's paused cards (#1366), derived the way main's
  // project-paused-tasks.ts builds them: per task, the row the card shows
  // (a live row beats a stale one, then the later startedAt), counted when it is
  // a suspended, non-transient row with no startBlockedReason on a card still on
  // the board. A status or removal a spec fires through __mockFireStatus /
  // __mockFireRemoved is laid over `sessions` here, as main's registry would hold
  // it, without writing it into `sessions` (which sessions.list serves).
  var pausedStatusOverlay = {};
  var pausedRemovedIds = {};
  var pausedTasksListeners = [];
  var lastPausedTasksJson = null;
  var LIVE_SESSION_STATUSES = ['running', 'queued'];
  function mockPausedTasksByProject() {
    var rowsById = {};
    sessions.forEach(function (session) { rowsById[session.id] = session; });
    Object.keys(pausedStatusOverlay).forEach(function (sessionId) {
      rowsById[sessionId] = Object.assign({}, rowsById[sessionId] || {}, pausedStatusOverlay[sessionId]);
    });
    var currentByTaskId = {};
    Object.keys(rowsById).forEach(function (sessionId) {
      var session = rowsById[sessionId];
      if (pausedRemovedIds[sessionId] || session.transient || !session.taskId) return;
      var current = currentByTaskId[session.taskId];
      if (!current) { currentByTaskId[session.taskId] = session; return; }
      var currentLive = LIVE_SESSION_STATUSES.indexOf(current.status) >= 0;
      var sessionLive = LIVE_SESSION_STATUSES.indexOf(session.status) >= 0;
      if (currentLive !== sessionLive) { if (sessionLive) currentByTaskId[session.taskId] = session; return; }
      if ((session.startedAt || '') > (current.startedAt || '')) currentByTaskId[session.taskId] = session;
    });
    var byProject = {};
    Object.keys(currentByTaskId).forEach(function (taskId) {
      var session = currentByTaskId[taskId];
      if (session.status !== 'suspended' || session.startBlockedReason) return;
      var task = tasks.find(function (row) { return row.id === taskId; });
      if (!task || task.archived_at) return;
      // An untagged row belongs to the open project, as tasks.list shows it.
      var projectId = task.projectId || session.projectId || currentProjectId;
      if (!projectId) return;
      var lane = swimlanes.find(function (row) { return row.id === task.swimlane_id; });
      if (!byProject[projectId]) byProject[projectId] = [];
      byProject[projectId].push({
        entry: {
          taskId: task.id,
          displayId: task.display_id,
          title: task.title,
          columnName: lane ? lane.name : '',
          suspendedBy: session.suspendedBy || null,
          boardId: lane ? mockBoardIdOfLane(lane, projectId) : null,
        },
        lanePosition: lane ? lane.position : Number.MAX_SAFE_INTEGER,
        taskPosition: task.position || 0,
      });
    });
    var result = {};
    Object.keys(byProject).forEach(function (projectId) {
      result[projectId] = byProject[projectId]
        .sort(function (left, right) { return left.lanePosition - right.lanePosition || left.taskPosition - right.taskPosition; })
        .map(function (item) { return item.entry; });
    });
    return result;
  }
  // Main pushes on a session event or a board write, debounced and deduped.
  // The mock pushes at once, deduped the same way.
  function pushMockPausedTasks() {
    var pausedTasks = mockPausedTasksByProject();
    var json = JSON.stringify(pausedTasks);
    if (json === lastPausedTasksJson) return;
    lastPausedTasksJson = json;
    pausedTasksListeners.slice().forEach(function (listener) { listener(JSON.parse(json)); });
  }
  function notePausedStatus(sessionId, session) {
    if (session) pausedStatusOverlay[sessionId] = Object.assign({}, session);
    delete pausedRemovedIds[sessionId];
    pushMockPausedTasks();
  }
  function notePausedRemoved(sessionId) {
    pausedRemovedIds[sessionId] = true;
    pushMockPausedTasks();
  }
  // The boards a spec or the user made, by project. A project absent here has
  // the one unnamed board every project starts with. A spec seeds more by
  // writing window.__mockProjectBoards = { <projectId>: [{ id, name }] } and
  // giving each swimlane its board_id. The home board is the one seeded with
  // is_home, else the first.
  var projectBoards = {};
  var projectBoardsListeners = [];
  function mockBoardsOf(projectId) {
    if (!projectBoards[projectId]) {
      var seeded = (window.__mockProjectBoards || {})[projectId];
      projectBoards[projectId] = seeded
        ? seeded.map(function (board) { return { id: board.id, name: board.name, is_home: Boolean(board.is_home) }; })
        : [{ id: projectId + '-board', name: null, is_home: true }];
      if (!projectBoards[projectId].some(function (board) { return board.is_home; })) projectBoards[projectId][0].is_home = true;
    }
    return projectBoards[projectId];
  }
  function mockHomeBoardIdOf(projectId) {
    return mockBoardsOf(projectId).find(function (board) { return board.is_home; }).id;
  }
  function mockBoardIdOfLane(lane, projectId) {
    return lane.board_id || mockHomeBoardIdOf(projectId);
  }
  // A column as main returns it, always on a board. A seeded row that names none is on the home
  // board of whichever project reads it, so the row itself is left without one.
  function mockLaneRow(lane, projectId) {
    return lane.board_id ? lane : Object.assign({}, lane, { board_id: mockHomeBoardIdOf(projectId) });
  }
  // An untagged column or task belongs to the open project, as list() shows it.
  function mockLanesOfBoard(projectId, boardId) {
    return swimlanes.filter(function (lane) {
      return (lane.projectId || currentProjectId) === projectId && mockBoardIdOfLane(lane, projectId) === boardId;
    });
  }
  function mockTasksOfBoard(projectId, boardId) {
    var laneIds = mockLanesOfBoard(projectId, boardId).map(function (lane) { return lane.id; });
    return tasks.filter(function (task) { return laneIds.indexOf(task.swimlane_id) >= 0; });
  }
  function mockBoardsByProject() {
    var result = {};
    projects.forEach(function (project) {
      var boards = mockBoardsOf(project.id);
      var boardIdByTaskId = {};
      if (boards.length > 1) {
        boards.forEach(function (board) {
          mockTasksOfBoard(project.id, board.id).forEach(function (task) {
            if (sessions.some(function (session) { return session.taskId === task.id; })) boardIdByTaskId[task.id] = board.id;
          });
        });
      }
      result[project.id] = {
        boards: boards.map(function (board) {
          return { id: board.id, name: board.name, isHome: board.is_home, taskCount: mockTasksOfBoard(project.id, board.id).length };
        }),
        boardIdByTaskId: boardIdByTaskId,
      };
    });
    return result;
  }
  function pushMockProjectBoards() {
    var boards = mockBoardsByProject();
    projectBoardsListeners.slice().forEach(function (listener) { listener(JSON.parse(JSON.stringify(boards))); });
  }
  // Main's own refusals (project-board-service.ts), in its words.
  function mockFreeBoardName(projectId, name, exceptBoardId) {
    var trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('A board needs a name.');
    var taken = mockBoardsOf(projectId).find(function (board) {
      return board.id !== exceptBoardId && (board.name || 'Default').toLowerCase() === trimmed.toLowerCase();
    });
    if (taken) throw new Error('A board named "' + (taken.name || 'Default') + '" already exists.');
    return trimmed;
  }
  let projectConfigs = {};
  let nextDisplayId = 1;
  let bulkDeleteProgressCallbacks = [];
  let searchHits = [];
  // The conversation index. `memoryStatus` feeds the Knowledge Graph
  // settings tab's index and model status. Seeded via
  // __mockPreConfigure (mirrors searchHits).
  let memoryStatus = {
    indexingEnabled: true,
    semantic: 'disabled',
    model: { id: 'granite-r2', displayName: 'Granite English R2', tier: 'best', approxSizeMb: 153, dimensions: 768, state: 'absent' },
  };
  // Knowledge Graph fixture. null means "no projection cached yet", which is the
  // first-open state the surface must handle without looking broken. Seeded via
  // __mockPreConfigure (mirrors searchHits).
  let knowledgeGraphSnapshot = null;
  // The Projects picker's list. Empty by default, which reads as a list not yet
  // loaded and leaves the picker out (the real app always lists at least the
  // open project); seeded via __mockPreConfigure.
  let knowledgeGraphProjects = [];
  // Task summaries by task id, for the selected conversation's panel. Empty by
  // default, the same as summaries switched off.
  let memoryTaskSummaries = {};
  // The completed task view's report by task id, mutable in place through
  // __mockPreConfigure. A task missing here gets one derived from its summary
  // (buildMockTaskReport).
  const taskReportCache = {};
  // The agent's last message by task id ({ text, writtenAt }), for a completed
  // task whose summary is not written. Missing reads as none.
  const taskLastMessages = {};
  // A derived report's run facts by task id ({ agent, effort, permissionMode }),
  // for a seed that recorded the run (the web demo's archived tasks).
  const taskRunFacts = {};
  // Per-project snapshots for a multi-project scope, keyed by project id.
  // A project missing here falls back to knowledgeGraphSnapshot.
  let knowledgeGraphSnapshotsByProject = {};
  let knowledgeGraphAnswerResult = null;
  // Conversation viewer fixtures. `transcriptSeeds` maps a sessionId to a
  // TranscriptGetResponse; `transcriptSessionsByTask` maps a taskId to the
  // ConversationSessionMeta[] the session picker offers. Both seeded via
  // __mockPreConfigure (mirrors searchHits).
  let transcriptSeeds = {};
  let transcriptSessionsByTask = {};
  // Browser pane state. Per-task URL overrides live here; project default is
  // resolved through projectConfigs.<path>.browser.defaultUrl. captureCalls is
  // a call log so tests can assert the prompt payload that would have been
  // shipped to the agent.
  let browserUrls = {};
  // Which project each task URL was saved against, so a test can assert a
  // popped-out or backgrounded pane wrote to its OWN project's sidecar.
  let browserUrlProjects = {};
  let browserCaptureCalls = [];
  // A message makes the next captureAndSend reject with it, as main does when
  // the agent's terminal cannot take the paste.
  let browserCaptureFailure = null;
  // While set, captureAndSend logs its call and then waits, so a spec can act
  // while a Send is in flight. See __mockBrowser.holdCaptureUntilReleased.
  let browserCaptureHold = null;
  let browserAnnotationDrafts = {};
  // Tasks whose `window.__mockBrowserAnnotationDrafts` seed was already read, so a Clear or a Send
  // that empties the draft does not bring the seed back on the next load.
  let annotationDraftsHydrated = {};
  let browserAnnotationCaptureCount = 0;
  let browserPaneCalls = [];
  let browserZoomSubscribers = [];
  let browserPaneOpenSubscribers = [];
  let browserPaneCloseSubscribers = [];
  // A Browser pop-out window's subscribers to main's relayed link click
  // (onNavigateRequest), fired by window.__mockBrowser.emitNavigateRequest.
  let browserNavigateRequestSubscribers = [];
  let browserAgentInputSubscribers = [];
  // Viewport overrides an agent imposed, keyed by guest webContentsId, plus the
  // pane subscribers that render them as the toolbar chip.
  let browserViewportSubscribers = [];
  let browserViewportSeed = {};
  // Tasks whose one browser surface is currently OFFSCREEN. Only main can see
  // these (an offscreen BrowserWindow has no renderer to register itself), so
  // the UI tier drives them through the emit/seed helpers below.
  let browserOffscreenSubscribers = [];
  let browserOffscreenSeed = [];
  // Main's stopped-page map (task #1226), keyed by owner key with why. Main is
  // its one writer, so the UI tier drives it through emitCrashedSurfaces below.
  let browserCrashedSubscribers = [];
  let browserCrashedSeed = {};
  // Each Command Terminal slot's saved Browser layout, keyed `<projectId>::<slot>`.
  let commandTerminalBrowserStates = {};
  let browserDownloadSubscribers = [];
  let browserUserKeySubscribers = [];
  // Browser pane tool shortcuts main matched while a guest held focus.
  let browserPaneShortcutSubscribers = [];
  // Guest mouse back/forward presses forwarded from main. A real guest
  // consumes the mouse, so this push is the only way they reach the renderer.
  let browserGuestMouseSubscribers = [];
  // Pop-out engine call log: open/close/focus invocations, so a test can
  // assert the title-bar / surface-header trigger called the right verb
  // (e.g. focus() instead of toggling the in-app overlay) without a real
  // OS window. See window.__mockPopOut below.
  let popOutCalls = [];
  let popOutOpenResult = true;
  // Which pop-out instance keys main currently reports as open, plus the
  // popOut:changed push subscribers. A spec drives both through
  // window.__mockFirePopOutChanged below, which is the ONLY way to exercise the
  // real push path (App.tsx subscribes onChanged at mount).
  let popOutOpenKeys = [];
  let popOutChangedSubscribers = [];
  // A warm pop-out page's pending popOut.awaitAdoption() asks, and the
  // descriptor __mockPopOut.adopt() answered them with. The seed of that
  // adoption goes to every ask of this page, pending then or made after, as
  // main answers every ask of the page that was loading at adoption.
  let popOutAdoptionWaiters = [];
  let popOutAdoptedDescriptor = null;
  let popOutLoadedPageSeed;
  // Every popOut.setPrewarmDemand(kind, wanted) ask, in order. Its own list:
  // the call log above is asserted whole by specs that count opens.
  let popOutPrewarmCalls = [];
  let popOutCommandTerminalRevealSubscribers = [];

  /**
   * Mirror of shared/pop-out/pop-out.ts popOutInstanceKey, for the mock's isOpen(). This file is
   * loaded via addInitScript as plain browser JS, so it cannot import the real builder and
   * has to hand-copy it. Two things drift silently if pop-out.ts changes: the global-kind
   * list below duplicates GLOBAL_KINDS, and the segment order duplicates the builder's.
   * Update both together. Nothing catches a drift today because electronAPI.popOut.isOpen()
   * has no caller in src/ - the renderer reads openness off pop-out-store instead - so this
   * mirror is only here to keep the fake API self-consistent with listOpen().
   */
  function popOutKeyOf(kind, params) {
    if (kind === 'stats' || kind === 'monitor' || kind === 'knowledge-graph' || kind === 'workflows') return kind;
    if (kind === 'command-terminal') return kind + ':' + (params && params.projectId);
    const taskKey = kind + ':' + (params && params.projectId) + ':' + (params && params.taskId);
    if (kind === 'changes-file') return taskKey + ':' + (params && params.filePath);
    return taskKey;
  }
  // Call log for window.electronAPI.window.* (minimize/maximize/close), so a
  // test can assert a title-bar / pop-out-frame control invoked the right verb
  // without a real OS window. See window.__mockWindowControls below.
  let windowControlCalls = [];

  // Resolve the git diff fixture for a request. A test can seed a single fixture
  // via window.__mockGitDiff, per-scope fixtures via window.__mockGitDiffByScope
  // = { working: {...}, staged: {...}, branch: {...} }, per-commit fixtures
  // via window.__mockGitDiffByCommit = { '<oid>': {...} } (checked first, since a
  // commit selection overrides scope), or per-worktree fixtures via
  // window.__mockGitDiffByWorktree = { '<worktree folder>': { working, staged, branch } },
  // matched on the request's worktreePath (the sample install seeds one per task).
  // Resolve a per-worktree fixture map (keyed by worktree FOLDER name) for a request's
  // worktreePath. A worktree path ends in its folder, so the path's last segment is tried
  // first. The substring scan below it is unanchored: it matches any key that appears anywhere
  // in the path, so two slugs where one is a prefix of the other would resolve by Object.keys
  // order rather than by which folder the path is actually in. Today's slugs carry random
  // suffixes and do not collide, which is why the scan is kept as the fallback rather than
  // replaced outright. Shared by diffFiles, branchSummary, commitGraph, fileHistory, and blame,
  // which the sample install seeds per task (window.__mock*ByWorktree).
  // One git action (window.electronAPI.git.commit / push / createPullRequest).
  async function runMockGitAction(action, target, input, projectId) {
    window.__mockGitActionCalls = window.__mockGitActionCalls || [];
    window.__mockGitActionCalls.push({ action: action, target: target, input: input, projectId: projectId || null });
    if (window.__mockGitActionDeferred) {
      window.__mockGitActionDeferred = false;
      await new Promise(function (resolve) { window.__mockGitActionResolve = resolve; });
    }
    var seeded = window.__mockGitActionResult;
    if (seeded && seeded[action]) return seeded[action];
    if (seeded && seeded.outcome) return seeded;
    return { outcome: 'done' };
  }

  function resolveByWorktree(byWorktree, worktreePath) {
    if (!byWorktree || !worktreePath) return null;
    var segments = worktreePath.split(/[\\/]/);
    var lastSegment = segments[segments.length - 1] || segments[segments.length - 2] || '';
    if (byWorktree[lastSegment]) return byWorktree[lastSegment];
    var folders = Object.keys(byWorktree);
    for (var folderIndex = 0; folderIndex < folders.length; folderIndex++) {
      var folder = folders[folderIndex];
      if (worktreePath.indexOf(folder) !== -1 && byWorktree[folder]) return byWorktree[folder];
    }
    return null;
  }

  function resolveGitDiffFixture(request) {
    var commitOid = request && request.commitOid;
    var byCommit = (typeof window !== 'undefined' && window.__mockGitDiffByCommit) || null;
    if (commitOid && byCommit && byCommit[commitOid]) return byCommit[commitOid];
    // A completed task's whole change: window.__mockGitDiffByRange = { '<base>..<head>': {...} },
    // checked after the commit (a commit selection inside a range wins) and before scope.
    var range = request && request.range;
    var byRange = (typeof window !== 'undefined' && window.__mockGitDiffByRange) || null;
    if (range && byRange && byRange[range.base + '..' + range.head]) return byRange[range.base + '..' + range.head];
    var scope = (request && request.scope) || 'branch';
    var byScope = (typeof window !== 'undefined' && window.__mockGitDiffByScope) || null;
    if (byScope && byScope[scope]) return byScope[scope];
    var byWorktree = (typeof window !== 'undefined' && window.__mockGitDiffByWorktree) || null;
    var forWorktree = resolveByWorktree(byWorktree, (request && request.worktreePath) || '');
    if (forWorktree && forWorktree[scope]) return forWorktree[scope];
    // Nothing is staged unless a test seeds it: the Working view reads `staged` beside `working`,
    // and the flat fixture answering both would list every file in both groups.
    if (scope === 'staged') return null;
    return (typeof window !== 'undefined' && window.__mockGitDiff) || null;
  }

  let config = Object.assign({
    theme: 'dark',
    themeFollowsSystem: false,
    themeLight: 'light',
    themeDark: 'dark',
    sidebarVisible: true,
    boardLayout: 'horizontal',
    cardDensity: 'default',
    cardPreview: 'agent-latest-message',
    columnWidth: 'default',
    shrinkEmptyColumns: false,
    linkClickTarget: 'default',
    showTaskNumbers: false,
    showTaskPriority: true,
    showTaskLabels: true,
    showTaskArtifacts: true,
    showTaskIssues: true,
    showTaskPullRequests: true,
    terminalPanelVisible: true,
    animationsEnabled: true,
    statusBarVisible: true,
    diffViewMode: 'split',
    diffDefaultScope: 'working',
    diffIgnoreWhitespace: false,
    diffCollapseUnchanged: false,
    diffWrapLines: false,
    diffUseInlineWhenNarrow: true,
    diffFileSort: 'name',
    diffFlatList: false,
    changesChecksOpen: false,
    changesHistoryOpen: false,
    workflowsRunningFolded: false,
    workflowsPausedFolded: false,
    workflowsDraftFolded: false,
    workflowsFinishedFolded: false,
    gitPushAfterCommit: false,
    gitCreatePrAsDraft: false,
    terminal: {
      shell: null,
      fontFamily: 'Consolas, "Courier New", monospace',
      fontSize: 14,
      showPreview: false,
      panelHeight: 250,
      cursorStyle: 'block',
      colors: {},
    },
    sidebar: {
      width: 224,
    },
    agent: {
      permissionMode: 'acceptEdits',
      cliPaths: {},
      maxConcurrentSessionsEnabled: true,
      maxConcurrentSessions: 8,
      idleTimeoutEnabled: true,
      idleTimeoutMinutes: 30,
      autoResumeSessionsOnRestart: false,
      accounts: { orderMode: 'automatic', autoSwitchAtLimit: true },
      executionServers: {},
      execution: {},
      launchOptions: {},
    },
    git: {
      worktreesEnabled: true,
      autoCleanup: true,
      defaultBaseBranch: 'main',
      copyFiles: [],
      initScript: null,
      stopScript: null,
      linkNodeModules: true,
      linkFolders: [],
      holdPromptForInitScript: true,
      prAutoRefresh: true,
      autoFetch: true,
      prBypassCountsAsReady: true,
    },
    mcpServer: {
      enabled: true,
      bindAddress: '127.0.0.1',
    },
    contextBar: {
      showShell: true,
      showVersion: true,
      showElapsed: true,
      showCost: true,
      showToolCalls: true,
      showAgentActive: false,
      showTokens: true,
      showContextFraction: true,
      showProgressBar: true,
      showRateLimits: true,
    },
    notifications: {
      muted: false,
      appBadge: true,
      sounds: {
        onAgentIdle: 'off',
        onAgentCrash: 'off',
        onPlanComplete: 'off',
        onWorkflowComplete: 'off',
        onWorkflowStalled: 'off',
        onSpawnStalled: 'off',
      },
      customSounds: {},
      desktop: {
        onAgentIdle: true,
        onAgentCrash: true,
        onPlanComplete: true,
        onWorkflowComplete: true,
        onWorkflowStalled: true,
        onSpawnStalled: true,
      },
      toasts: {
        onAgentIdle: true,
        onAgentCrash: true,
        onPlanComplete: true,
        onWorkflowComplete: true,
        onWorkflowStalled: true,
        onSpawnStalled: true,
        durationSeconds: 5,
        maxCount: 5,
      },
      cooldownSeconds: 10,
    },
    backlog: {
      priorities: [
        { label: 'None', color: '#6b7280' },
        { label: 'Low', color: '#3b82f6' },
        { label: 'Medium', color: '#eab308' },
        { label: 'High', color: '#f97316' },
        { label: 'Urgent', color: '#ef4444' },
      ],
      labelColors: {},
    },
    hotkeyOverrides: {},
    workspaceByProject: {},
    commandTerminalWorkspace: null,
    commandTerminalPanel: null,
    commandTerminalPanelByShape: {},
    // Mirrors DEFAULT_CONFIG.commandTerminalRail.
    commandTerminalRail: { width: 300, collapsed: false },
    commandTerminalOpenProjectId: null,
    monitorWorkspace: null,
    // Mirrors DEFAULT_CONFIG.monitor. Required on AppConfig, and this file is .js
    // so tsc cannot catch its absence; without it a UI test has no way to seed a
    // persisted Agent Monitor view the way it can for every other config field.
    monitor: {
      layout: 'cards',
      groupBy: 'project',
      sort: 'longest-running',
      liveOnly: false,
      projectFilter: [],
      stateFilter: [],
      textFilter: '',
    },
    hasCompletedFirstRun: true,
    lastSeenReleaseNotesVersion: '',
    // Matches the mocked app.getVersion() below, so the app does not open on the
    // Updates page. Like hasCompletedFirstRun above, the mock models an
    // ESTABLISHED install; a spec that wants that launch seeds a different version
    // via __mockConfigOverrides.
    lastWhatsNewShownVersion: '0.1.0',
    // An established install has seen the Artifacts view's first-run card; a
    // spec that wants it seeds false via __mockPreConfigure.
    artifactsIntroSeen: true,
    skipDeleteConfirm: false,
    // Mirrors DEFAULT_CONFIG.skipBoardConfigConfirm. The board-config-change demo
    // scene overrides it to false so the confirm dialog it shows still opens.
    skipBoardConfigConfirm: true,
    autoFocusIdleSession: false,
    stopLeftoverProcesses: true,
    stayAwake: true,
    closeIdleBrowsers: true,
    autoUpdate: true,
    // Mirrors DEFAULT_CONFIG.windowLightDismiss in src/shared/types.ts. This is an
    // independent literal, so a change there does not turn this red on its own - keep
    // them in step or every UI test silently runs under the wrong policy.
    windowLightDismiss: 'focused',
    // true, because the mock models an established install (like hasCompletedFirstRun
    // above) that has already crossed the single -> focused default flip.
    hasMigratedWindowLightDismissDefault: true,
    hasMigratedIdleTimeoutDefault: true,
    hasMigratedSkipBoardConfigConfirmDefault: true,
    // true for the same reason: an established install has already run the one-shot
    // purge of seeded entries out of discoveredModelsByAgent (ConfigManager.load).
    hasPurgedSeededDiscoveredModels: true,
    // Tests pin English through config, never through the machine's language: the
    // display language is set, and the first-launch suggestion already answered, so
    // no spec sees the language toast whatever OS runs it. A spec that wants the
    // toast seeds window.__mockLanguageSuggestion and overrides these two.
    displayLanguage: 'en',
    hasAnsweredLanguageSuggestion: true,
    discoveredModelsByAgent: {},
    autoNameAskedTaskIds: [],
    autoNameRateLimitPerHour: 60,
    restoreWindowPosition: true,
    windowBounds: null,
    windowMaximized: false,
  }, window.__mockConfigOverrides || {});

  // Graphics recovery test hook (Sentry DESKTOP-18/DESKTOP-W): main can write
  // graphicsAccelerationEnabled: false during whenReady AFTER this renderer's
  // first config read, which is exactly the race App.tsx's own re-read
  // (useConfigStore.getState().loadConfig() inside the notice handler) exists
  // to close. Arm with window.__mockGraphicsAccelerationWriteLandsAfterBoot
  // (set before load, alongside a config seeded with the STALE pre-write
  // value): the first STALE_CALL_BUDGET config.get()/getGlobal() calls each
  // report the seeded value untouched, and every call after that reports
  // main's real write (graphicsAccelerationEnabled: false,
  // graphicsAccelerationOffBy: 'app'), mirroring configManager.save() in
  // src/main/index.ts's whenReady block.
  //
  // The budget is 4, not 1, because two OTHER things call loadConfig() during
  // boot with nothing to do with the GPU notice, and each is doubled by
  // React.StrictMode (src/renderer/index.tsx), which runs every mount effect
  // twice in this dev-server-backed tier:
  //   1. App.tsx's own top-level `loadConfig()` call (the boot read itself).
  //   2. useProjectSwitchEffect's mount-time reload (its null-branch with no
  //      project open, or its cold-path branch with one - either way, this
  //      fires once per mount).
  // That is 2 sources x 2 StrictMode passes = 4 incidental calls, all
  // dispatched synchronously in the same tick and settled before the GPU
  // notice's chain can reach its own inner loadConfig() call (behind two
  // extra microtask hops through readStatus().catch().then()). Empirically
  // confirmed via console instrumentation: with the notice's own re-read
  // removed, calls stop at exactly 4 (all stale); with it present, a genuine
  // 5th call lands after (corrected). Only the FIRST StrictMode pass's
  // readStatus() call ever produces a notice - it consumes
  // window.__mockGpuNoticePending on read, so the second pass's call is a
  // silent no-op - which is why the notice contributes exactly one extra
  // call rather than two.
  //
  // A spec exercising this must also pass `omitProject: true` and seed
  // `onboardedProjectIds` to a defined array (see graphics-recovery.spec.ts):
  // with a project seeded, useProjectSwitchEffect's cold path re-fires a
  // SECOND time once the project resolves (consuming budget beyond this
  // fixed accounting), and App.tsx's one-time onboardedProjectIds backfill
  // fires its own incidental updateConfig() otherwise.
  var GRAPHICS_ACCELERATION_STALE_CALL_BUDGET = 4;
  var graphicsAccelerationGetCallCount = 0;
  var graphicsAccelerationGetGlobalCallCount = 0;
  function withStaleGraphicsAccelerationOverride(effectiveConfig, callCount) {
    if (!window.__mockGraphicsAccelerationWriteLandsAfterBoot) return effectiveConfig;
    if (callCount <= GRAPHICS_ACCELERATION_STALE_CALL_BUDGET) return effectiveConfig;
    return Object.assign({}, effectiveConfig, {
      graphicsAccelerationEnabled: false,
      graphicsAccelerationOffBy: 'app',
    });
  }

  function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function now() {
    return new Date().toISOString();
  }

  /**
   * Last path segment, either separator. The chained
   * `split('/').pop() || split('\\').pop()` this replaces silently never reached its backslash
   * branch: splitting a pure-Windows path on '/' yields a one-element array whose only member is
   * the whole path, which is truthy. So a spec seeding a `C:\Users\dev\...` fixture path - the
   * form cross-platform-parity.md tells tests to use - got the entire path back as the project
   * name instead of the folder.
   */
  function basenameOf(inputPath) {
    return String(inputPath).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
  }

  function getAttachmentCount(taskId) {
    return attachments.filter(function (a) { return a.task_id === taskId; }).length;
  }

  // Every task row the mock hands out carries `artifacts` and `issue_links` (empty
  // lists unless a test seeded some), so a seeded row needs no field it does not care about.
  function withAttachmentCount(task) {
    return Object.assign({}, task, {
      attachment_count: getAttachmentCount(task.id),
      artifacts: task.artifacts || [],
      issue_links: task.issue_links || [],
    });
  }

  // Artifact edits, as main applies them on tasks.update. The mock is plain JS and
  // cannot import TypeScript, so this is a small copy of the rules. The real ones
  // live in src/shared/artifacts/task-artifacts.ts and tests/unit/task-artifacts.test.ts
  // owns them. The key, the 50 link limit and the link length limit are main's
  // (`artifactKey`, `MAX_TASK_ARTIFACTS`, `MAX_ARTIFACT_URL_LENGTH`). Differences
  // kept on purpose: a removed link is remembered per task in memory so a
  // description cannot add it back, and a changed description only detects links on
  // the few hosts the specs use (figma.com, miro.com, docs.google.com).
  var dismissedArtifactKeys = {};
  var DETECTED_ARTIFACT_HOSTS = ['figma.com', 'miro.com', 'docs.google.com'];
  var MAX_MOCK_TASK_ARTIFACTS = 50;
  var MAX_MOCK_ARTIFACT_URL_LENGTH = 8192;

  // One key per artifact, as `artifactKey` in src/shared/artifacts/artifact-platforms.ts
  // builds it: the host lowercased with no "www.", a trailing slash dropped, and
  // the path, query and fragment as written (a Figma file key is case-sensitive).
  function artifactKeyOf(url) {
    var text = String(url).trim();
    var parsed;
    try {
      parsed = new URL(text);
    } catch (error) {
      return text;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return text;
    var host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    var path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '';
    // A Claude canvas links each board by fragment, and every board is one
    // artifact, as main's `fragmentIsAnchor` keys it.
    var hash = fragmentIsAnchor(host, parsed.pathname) ? '' : parsed.hash;
    return 'https://' + host + (parsed.port ? ':' + parsed.port : '') + path + parsed.search + hash;
  }

  function fragmentIsAnchor(host, pathname) {
    return (host === 'claude.ai' && /^\/(artifact|public\/artifacts|code\/artifact)\//.test(pathname))
      || (host === 'claude.site' && /^\/artifacts\//.test(pathname));
  }

  // Whether a name sent with a held link replaces the row's, as main's `nameReplaces`.
  function artifactNameReplaces(row, source) {
    if (row.name === null || source === 'user') return true;
    if (source === 'publish') return row.name_from !== undefined;
    return false;
  }

  // `artifact` named `name`, with where the name came from when nobody chose it.
  function withArtifactName(artifact, name, nameFrom) {
    var named = Object.assign({}, artifact, { name: name });
    delete named.name_from;
    if (name !== null && nameFrom) named.name_from = nameFrom;
    return named;
  }

  function isHttpLink(url) {
    var text = String(url).trim();
    // Whitespace or a control character anywhere in a link refuses it, as main does.
    return text.length <= MAX_MOCK_ARTIFACT_URL_LENGTH && /^https?:\/\/[^\s/]+/i.test(text) && !/[\s\u0000-\u001f\u007f]/.test(text);
  }

  function cleanArtifactName(name) {
    var trimmed = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
    return trimmed === '' ? null : trimmed;
  }

  function applyMockArtifactChanges(task, changes, source) {
    var artifacts = (task.artifacts || []).slice();
    var dismissed = (dismissedArtifactKeys[task.id] || []).slice();
    (changes.remove || []).forEach(function (url) {
      var key = artifactKeyOf(url);
      if (!artifacts.some(function (a) { return artifactKeyOf(a.url) === key; })) return;
      artifacts = artifacts.filter(function (a) { return artifactKeyOf(a.url) !== key; });
      if (dismissed.indexOf(key) === -1) dismissed.push(key);
    });
    (changes.rename || []).forEach(function (entry) {
      var key = artifactKeyOf(entry.url);
      // A rename is a chosen name, so it drops a publish or borrowed mark.
      artifacts = artifacts.map(function (a) {
        return artifactKeyOf(a.url) === key ? withArtifactName(a, cleanArtifactName(entry.name)) : a;
      });
    });
    (changes.add || []).forEach(function (entry) {
      var url = String(entry.url || '').trim();
      if (!isHttpLink(url)) return;
      var key = artifactKeyOf(url);
      var existing = artifacts.findIndex(function (a) { return artifactKeyOf(a.url) === key; });
      var name = cleanArtifactName(entry.name);
      var nameFrom = name === null ? undefined : (entry.nameFrom || (source === 'publish' ? 'publish' : undefined));
      if (existing !== -1) {
        // A re-add never takes a name away: only a person's, or a publish over a title, replaces it.
        if (name !== null && artifactNameReplaces(artifacts[existing], source)) {
          artifacts[existing] = withArtifactName(artifacts[existing], name, nameFrom);
        }
        return;
      }
      if (source === 'detected' && dismissed.indexOf(key) !== -1) return;
      if (artifacts.length >= MAX_MOCK_TASK_ARTIFACTS) return;
      artifacts.push(withArtifactName({ url: url, source: source, added_at: now() }, name, nameFrom));
      dismissed = dismissed.filter(function (k) { return k !== key; });
    });
    dismissedArtifactKeys[task.id] = dismissed;
    return artifacts;
  }

  function detectedArtifactLinks(text) {
    var links = String(text || '').match(/https?:\/\/[^\s)>\]"']+/g) || [];
    return links.filter(function (link) {
      var host = link.replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/^www\./i, '').toLowerCase();
      return DETECTED_ARTIFACT_HOSTS.indexOf(host) !== -1;
    });
  }

  /** A new task row, as tasks.create and a workflow's Start and Add task write one. */
  function buildTaskRow(input, position) {
    var row = {
      id: uuid(),
      display_id: nextDisplayId++,
      title: input.title,
      description: input.description || '',
      swimlane_id: input.swimlane_id,
      position: position,
      agent: null,
      session_id: null,
      worktree_path: null,
      worktree_folder: null,
      worktree_skip_reason: null,
      branch_name: input.customBranchName || null,
      pushed_branch: null,
      pr_number: null,
      pr_url: null,
      pr_state: null,
      pr_merge_readiness: null,
      pr_head_sha: null,
      pr_head_branch: null,
      pr_head_repository: null,
      pr_maintainer_can_push: null,
      pr_head_local_sha: null,
      base_branch: input.baseBranch || null,
      resolved_base_branch: null,
      use_worktree: input.useWorktree != null ? (input.useWorktree ? 1 : 0) : null,
      labels: input.labels || [],
      priority: input.priority || 0,
      model_override: input.model_override || null,
      effort_override: input.effort_override || null,
      agent_override: input.agent_override || null,
      permission_mode: input.permission_mode || null,
      // Deliberately a plain passthrough, NOT a copy of the repository's
      // profile-vs-pin exclusivity: a dialog that sent both would then show
      // up as a failure here instead of being silently corrected.
      profile_id: input.profile_id || null,
      run_mode: input.run_mode || 'column_settings',
      automations_disabled: !!input.automations_disabled,
      auto_command: input.auto_command || null,
      attachment_count: 0,
      artifacts: [],
      issue_links: (input.issueLinks || []).map(function (link) { return Object.assign({}, link); }),
      archived_at: null,
      detail_view_state: null,
      workflow_id: null,
      workflow_project_id: null,
      route_start_swimlane_id: null,
      route_last_swimlane_id: null,
      skipped_swimlane_ids: [],
      wait_swimlane_ids: [],
      canvas_x: null,
      canvas_y: null,
      plan_approval: null,
      created_at: now(),
      updated_at: now(),
    };
    // The artifacts a create names, as main's `TaskRepository.create` stores them.
    if (input.artifacts && input.artifacts.length > 0) {
      // A create from the window is a person's, as main's TASK_CREATE handler records it.
      row.artifacts = applyMockArtifactChanges(row, { add: input.artifacts.map(function (entry) { return { url: entry.url, name: entry.name }; }) }, 'user');
    }
    return row;
  }

  function withAttachmentCounts(taskList) {
    return taskList.map(withAttachmentCount);
  }

  // Intentionally simpler than src/shared/config/object-utils.ts deepMerge: this mock
  // always recurses key-by-key and never replaces flat maps. That means typed
  // struct merge bugs (e.g. the contextBar showRateLimits regression) cannot be
  // caught here -- guard them with a unit test on the real deepMerge instead.
  function deepMerge(base, overrides) {
    var result = Object.assign({}, base);
    for (var key in overrides) {
      if (!overrides.hasOwnProperty(key)) continue;
      var value = overrides[key];
      if (
        value !== undefined &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        typeof result[key] === 'object' &&
        result[key] !== null
      ) {
        result[key] = deepMerge(result[key], value);
      } else if (value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  }

  /** Drop keys whose value is undefined; return undefined when nothing remains. */
  function pruneUndefined(obj) {
    var out = {};
    var has = false;
    for (var key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
        out[key] = obj[key];
        has = true;
      }
    }
    return has ? out : undefined;
  }

  /** Pick only the project-overridable keys from a config-like object. Non-setting
   *  keys that also live in config.json (importSources, browser, ...) are dropped,
   *  so they never seed into a new project.
   *  KEEP IN SYNC with pickOverridableSubset() in src/main/config/config-manager.ts */
  function pickOverridableSubset(source) {
    source = source || {};
    var agent = source.agent || {};
    var git = source.git || {};
    var result = {};
    if (source.theme !== undefined) result.theme = source.theme;
    if (source.themeFollowsSystem !== undefined) result.themeFollowsSystem = source.themeFollowsSystem;
    if (source.themeLight !== undefined) result.themeLight = source.themeLight;
    if (source.themeDark !== undefined) result.themeDark = source.themeDark;
    // terminal.* (shell, fontSize, fontFamily, cursorStyle) is global-only now -
    // see the comment on pickOverridableSubset() in src/main/config/config-manager.ts.
    // agent.execution is deliberately excluded - see the comment on
    // pickOverridableSubset() in src/main/config/config-manager.ts.
    if (agent.permissionMode !== undefined) result.agent = { permissionMode: agent.permissionMode };
    var pickedGit = pruneUndefined({
      worktreesEnabled: git.worktreesEnabled,
      autoCleanup: git.autoCleanup,
      defaultBaseBranch: git.defaultBaseBranch,
      copyFiles: git.copyFiles ? git.copyFiles.slice() : undefined,
      initScript: git.initScript,
      linkNodeModules: git.linkNodeModules,
      linkFolders: git.linkFolders ? git.linkFolders.slice() : undefined,
      holdPromptForInitScript: git.holdPromptForInitScript,
      prAutoRefresh: git.prAutoRefresh,
      autoFetch: git.autoFetch,
      prBypassCountsAsReady: git.prBypassCountsAsReady,
    });
    if (pickedGit) result.git = pickedGit;
    return result;
  }

  /** Snapshot the project-overridable subset of global config.
   *  KEEP IN SYNC with ConfigManager.getProjectOverridableDefaults() in src/main/config/config-manager.ts */
  function snapshotOverridableDefaults() {
    return pickOverridableSubset(config);
  }

  /** Clone settings from the most recently opened project that has overrides.
   *  Falls back to snapshotOverridableDefaults() if no projects have overrides.
   *  KEEP IN SYNC with getLastProjectOverrides() in src/main/ipc/helpers/project-create.ts */
  function getLastProjectDefaults(excludePath) {
    var sorted = projects.slice().sort(function (a, b) {
      return (b.last_opened || '').localeCompare(a.last_opened || '');
    });
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i].path === excludePath) continue;
      var overrides = projectConfigs[sorted[i].path];
      if (!overrides) continue;
      var subset = pickOverridableSubset(overrides);
      if (Object.keys(subset).length > 0) return subset;
    }
    return snapshotOverridableDefaults();
  }

  // Mirrors the production seed in src/main/db/migrations/default-data.ts;
  // tests/unit/default-swimlanes-seed-parity.test.ts binds the two lists.
  var DEFAULT_SWIMLANES = [
    { name: 'To Do', description: null, role: 'todo', color: '#6b7280', icon: 'layers', is_archived: false, is_ghost: false, permission_mode: null, auto_spawn: false, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: null, plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
    { name: 'Planning', description: null, role: null, color: '#8b5cf6', icon: 'map', is_archived: false, is_ghost: false, permission_mode: 'plan', auto_spawn: true, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: '__executing__', plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
    { name: 'Executing', description: null, role: null, color: '#3b82f6', icon: 'square-terminal', is_archived: false, is_ghost: false, permission_mode: null, auto_spawn: true, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: null, plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
    { name: 'Code Review', description: null, role: null, color: '#f59e0b', icon: 'code', is_archived: false, is_ghost: false, permission_mode: null, auto_spawn: true, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: null, plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
    { name: 'Testing', description: null, role: null, color: '#06b6d4', icon: 'flask-conical', is_archived: false, is_ghost: false, permission_mode: null, auto_spawn: true, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: null, plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
    { name: 'Merge', description: null, role: null, color: '#f97316', icon: 'merge', is_archived: false, is_ghost: false, permission_mode: null, auto_spawn: true, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: null, plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
    { name: 'Done', description: null, role: 'done', color: '#10b981', icon: 'circle-check-big', is_archived: true, is_ghost: false, permission_mode: null, auto_spawn: false, auto_command: null, auto_command_mode: 'immediate', first_message_enabled: true, first_message: null, first_message_filter: null, first_message_condition: null, plan_exit_target_id: null, plan_approval: 'manual', agent_override: null, model_override: null, effort_override: null, handoff_context: false, session_target: 'main', session_spawn_strategy: 'create_or_resume', max_agents: null },
  ];

  var MOCK_PROJECT_ENTRIES = [
    { path: 'src', kind: 'directory', parentPath: undefined },
    { path: 'src/main', kind: 'directory', parentPath: 'src' },
    { path: 'src/main/index.ts', kind: 'file', parentPath: 'src/main' },
    { path: 'src/renderer', kind: 'directory', parentPath: 'src' },
    { path: 'src/renderer/components', kind: 'directory', parentPath: 'src/renderer' },
    { path: 'src/renderer/components/DescriptionEditor.tsx', kind: 'file', parentPath: 'src/renderer/components' },
    { path: 'README.md', kind: 'file', parentPath: undefined },
    { path: 'docs/worktree-strategy.md', kind: 'file', parentPath: 'docs' },
  ];

  function normalizeEntryQuery(query) {
    return (query || '').trim().replace(/^[@./]+/, '').toLowerCase();
  }

  function scoreMockProjectEntry(entry, query) {
    if (!query) return entry.kind === 'directory' ? 0 : 1;
    var normalizedPath = entry.path.toLowerCase();
    if (normalizedPath.indexOf(query) !== -1) return 0;
    return null;
  }

  function noop() {}

  // `config.onChanged` subscribers. A REAL list rather than a stub: the
  // Knowledge Graph re-reads its snapshot on this signal, so a no-op made that
  // path untestable and any spec asserting live refresh would pass without
  // exercising it. Tests fire it with `window.__mockEmitConfigChanged()`.
  const mockConfigChangedListeners = [];
  window.__mockEmitConfigChanged = function () {
    mockConfigChangedListeners.slice().forEach(function (listener) { listener(); });
  };

  // `agents.onListChanged` subscribers. Tests fire it with
  // `window.__mockAgentListChanged()`, as main does once its read after a launch
  // differs from the list the launch was shown.
  const agentListChangedListeners = [];
  window.__mockAgentListChanged = function () {
    agentListChangedListeners.slice().forEach(function (listener) { listener(); });
  };

  // What config.set / setProjectOverrides / setProjectOverridesByPath resolve with.
  // Defaults to a write that reached disk; a test forces the failure path by setting
  // window.__mockConfigSetPersisted = false, which is what the settings panel's
  // "This setting did not save" toast keys off (Sentry DESKTOP-1C). Read per call,
  // not captured once, so a test can flip it mid-run to simulate a disk recovering.
  // Note the real ConfigManager.save() updates its in-memory config even when the
  // write fails, so the mock deliberately still applies the partial before returning
  // persisted: false.
  function configSetResult() {
    return { persisted: window.__mockConfigSetPersisted !== false };
  }

  // A REJECTED write is a different failure from one that degraded: the real
  // project-scoped handlers throw for an unknown or unopened project, and the settings
  // panel reports that separately (with no settings-file clause).
  //
  // Called BEFORE the mock applies the partial, because the real handlers throw their
  // precondition before ever reaching ConfigManager - nothing is written on that path.
  // Rejecting after the mutation would leave mock state a rejected real write never
  // produces, which is a trap for any later test that asserts on state after a reject.
  function rejectConfigSetIfConfigured() {
    if (window.__mockConfigSetRejects) {
      throw new Error(String(window.__mockConfigSetRejects));
    }
  }

  // Board Profiles live in kangentic.json, not the DB, so the mock keeps them
  // in a plain module-scope array. Declared here (alongside noop) rather than
  // beside the boardConfig object, whose neighbouring `state` bindings belong to
  // IIFEs that have already closed by that point.
  //
  // One list per project, as each project has its own file. A project
  // window.__mockBoardProfilesByProject names starts from that list, the first one
  // opened otherwise starts from window.__mockBoardProfiles, and any other has none.
  const mockBoardProfileSeed = window.__mockBoardProfiles
    ? JSON.parse(JSON.stringify(window.__mockBoardProfiles))
    : [];
  const mockBoardProfilesByProjectId = {};
  let mockBoardProfileSeedOwner = null;

  function mockBoardProfilesFor(projectId) {
    const targetId = projectId || currentProjectId || '';
    if (!mockBoardProfileSeedOwner) mockBoardProfileSeedOwner = currentProjectId;
    if (mockBoardProfilesByProjectId[targetId]) return mockBoardProfilesByProjectId[targetId];
    const seededByProject = (window.__mockBoardProfilesByProject || {})[targetId];
    if (seededByProject) return seededByProject;
    return targetId === (mockBoardProfileSeedOwner || '') ? mockBoardProfileSeed : [];
  }

  // Main's refuseUnlessOpen: a column write for a board that is no longer the open one.
  function mockRefuseUnlessOpen(projectId) {
    if (projectId && projectId !== currentProjectId) {
      throw new Error('Another project was opened before this column change was saved');
    }
  }

  function mockSetBoardProfiles(projectId, profiles) {
    mockBoardProfilesByProjectId[projectId || currentProjectId || ''] = JSON.parse(JSON.stringify(profiles));
  }

  // Saved prompts live in the two board files, as main keeps them (#1403):
  // { [projectPath]: { team: BoardPromptEntry[], local: BoardPromptEntry[] } }.
  // Seed with window.__mockBoardPromptFiles. A project nobody seeded has no
  // entries, so it lists the four starters as shipped. The renderer resolves the
  // lists itself (src/shared/board/board-prompts.ts), so this stand-in only stores them.
  const mockBoardPromptFiles = window.__mockBoardPromptFiles
    ? JSON.parse(JSON.stringify(window.__mockBoardPromptFiles))
    : {};
  const mockBoardPromptListeners = [];
  const MOCK_PROMPT_STARTER_IDS = ['review-board', 'right-size-models', 'review-backlog', 'suggest-prompts'];

  function mockPromptFilesFor(projectPath) {
    if (!mockBoardPromptFiles[projectPath]) mockBoardPromptFiles[projectPath] = { team: [], local: [] };
    return mockBoardPromptFiles[projectPath];
  }

  function mockPromptEntryKey(entry) {
    return entry.starter ? 'starter:' + entry.starter : entry.id;
  }

  /**
   * The menu order of a project's prompts as ids, as `resolveBoardPrompts`
   * orders them: starters no entry names first in shipped order, then the Team
   * file, then the Personal file, removed starters left out. A starter entry in
   * the Team file before the first own prompt keeps the shipped places of the
   * untouched ones around it well enough for the mock's purposes.
   */
  function mockPromptOrder(files) {
    const named = new Set(files.team.concat(files.local).filter(function (entry) { return entry.starter; }).map(function (entry) { return entry.starter; }));
    const untouched = MOCK_PROMPT_STARTER_IDS.filter(function (starter) { return !named.has(starter); }).map(function (starter) { return 'starter:' + starter; });
    const listed = function (entries) { return entries.filter(function (entry) { return !entry.removed; }).map(mockPromptEntryKey); };
    const localKeys = new Set(files.local.map(mockPromptEntryKey));
    return untouched.concat(listed(files.team).filter(function (key) { return !localKeys.has(key); }), listed(files.local));
  }

  /** Rebuild both files in `order`, Team first: an untouched starter is written bare to hold its place. */
  function mockArrangePrompts(files, order) {
    const byKey = {};
    files.team.forEach(function (entry) { byKey[mockPromptEntryKey(entry)] = { entry: entry, file: 'team' }; });
    files.local.forEach(function (entry) { byKey[mockPromptEntryKey(entry)] = { entry: entry, file: 'local' }; });
    const team = [];
    const local = [];
    order.forEach(function (key) {
      const found = byKey[key];
      if (found && found.file === 'local') local.push(found.entry);
      else team.push(found ? found.entry : { starter: key.slice('starter:'.length) });
    });
    const removed = function (entries) { return entries.filter(function (entry) { return entry.removed; }); };
    return { team: team.concat(removed(files.team)), local: local.concat(removed(files.local)) };
  }

  function mockApplyPromptChange(projectPath, change) {
    const files = JSON.parse(JSON.stringify(mockPromptFilesFor(projectPath)));
    const order = mockPromptOrder(files);
    const withoutKey = function (entries, key) { return entries.filter(function (entry) { return mockPromptEntryKey(entry) !== key; }); };
    const placed = function (ids, id, position) {
      const rest = ids.filter(function (existing) { return existing !== id; });
      if (typeof position !== 'number') return rest.concat([id]);
      const index = Math.min(Math.max(position - 1, 0), rest.length);
      return rest.slice(0, index).concat([id], rest.slice(index));
    };
    let next;
    if (change.kind === 'reorder') {
      if (change.ids.length !== order.length || !change.ids.every(function (id) { return order.indexOf(id) !== -1; })) return { ok: false, reason: 'stale' };
      next = mockArrangePrompts(files, change.ids);
    } else if (change.kind === 'add-starter') {
      const key = 'starter:' + change.starterId;
      next = { team: withoutKey(files.team, key), local: withoutKey(files.local, key) };
    } else if (change.kind === 'delete') {
      if (order.indexOf(change.id) === -1) return { ok: false, reason: 'stale' };
      const starter = change.id.indexOf('starter:') === 0 ? change.id.slice('starter:'.length) : null;
      const inLocal = files.local.some(function (entry) { return mockPromptEntryKey(entry) === change.id; });
      const removal = starter ? [{ starter: starter, removed: true }] : [];
      next = inLocal
        ? { team: withoutKey(files.team, change.id), local: withoutKey(files.local, change.id).concat(removal) }
        : { team: withoutKey(files.team, change.id).concat(removal), local: withoutKey(files.local, change.id) };
    } else {
      const prompt = change.prompt;
      if (!prompt.name.trim() || !prompt.body.trim()) return { ok: false, reason: 'invalid' };
      const starter = prompt.id.indexOf('starter:') === 0 ? prompt.id.slice('starter:'.length) : null;
      const entry = starter
        ? { starter: starter, name: prompt.name.trim(), icon: prompt.icon, message: prompt.body }
        : { id: prompt.id, name: prompt.name.trim(), icon: prompt.icon, message: prompt.body };
      if (change.kind === 'create' && order.indexOf(prompt.id) !== -1) return { ok: false, reason: 'stale' };
      if (change.kind === 'update' && order.indexOf(prompt.id) === -1) return { ok: false, reason: 'stale' };
      const wasLocal = files.local.some(function (item) { return mockPromptEntryKey(item) === prompt.id; });
      const scope = change.scope || (wasLocal ? 'personal' : 'team');
      const team = withoutKey(files.team, prompt.id);
      const local = withoutKey(files.local, prompt.id);
      if (scope === 'personal') local.push(entry); else team.push(entry);
      const ids = change.kind === 'create'
        ? placed(order.concat([prompt.id]), prompt.id, change.position)
        : (change.position === undefined ? order : placed(order, prompt.id, change.position));
      next = mockArrangePrompts({ team: team, local: local }, ids);
    }
    // Main writes and broadcasts only when a file changes, so a no-op change sends nothing.
    const changed = JSON.stringify(next) !== JSON.stringify(files);
    mockBoardPromptFiles[projectPath] = next;
    if (changed) mockBoardPromptListeners.slice().forEach(function (listener) { listener(projectPath); });
    return { ok: true, files: JSON.parse(JSON.stringify(next)) };
  }

  /**
   * Copy `window.__mockAutomations` into the live array, once. Called from
   * `automations.list()` rather than at module scope, so a demo scene's seed
   * (assigned after this file runs) is still picked up. After the first call the
   * array is the mock's own state again, so `replaceForColumn` behaves normally.
   */
  /**
   * A Text match as the repository stores it (`normalizeTextMatch` in
   * `src/shared/automations/final-line-match.ts`): one pattern per line, each trimmed,
   * blank lines dropped, or null when none is left.
   */
  function mockNormalizeTextMatch(value) {
    if (typeof value !== 'string') return null;
    var lines = value.split(/\r\n|\r|\n/).map(function (line) { return line.trim(); }).filter(function (line) { return line !== ''; });
    return lines.length > 0 ? lines.join('\n') : null;
  }

  /**
   * A row's Task lines as the repository stores them (`normalizeTaskFilter` in
   * `src/shared/automations/automation-filter.ts`): each kind's With and Without lists of
   * whole levels and trimmed labels, deduped, a bare list read as With (#1303),
   * or null when all four lists are empty.
   */
  function mockFilterLists(raw) {
    if (Array.isArray(raw)) return { with: raw, without: [] };
    if (raw && typeof raw === 'object') {
      return { with: Array.isArray(raw.with) ? raw.with : [], without: Array.isArray(raw.without) ? raw.without : [] };
    }
    return { with: [], without: [] };
  }
  function mockLevels(values) {
    var levels = [];
    values.forEach(function (level) {
      if (typeof level === 'number' && Number.isInteger(level) && level >= 0 && levels.indexOf(level) === -1) levels.push(level);
    });
    return levels.sort(function (first, second) { return first - second; });
  }
  function mockLabels(values) {
    var labels = [];
    values.forEach(function (label) {
      var trimmed = typeof label === 'string' ? label.trim() : '';
      if (trimmed !== '' && labels.indexOf(trimmed) === -1) labels.push(trimmed);
    });
    return labels;
  }
  function mockNormalizeTaskFilter(value) {
    if (!value || typeof value !== 'object') return null;
    var priorityLists = mockFilterLists(value.priorities);
    var labelLists = mockFilterLists(value.labels);
    var priorities = { with: mockLevels(priorityLists.with), without: mockLevels(priorityLists.without) };
    var labels = { with: mockLabels(labelLists.with), without: mockLabels(labelLists.without) };
    if (priorities.with.length + priorities.without.length + labels.with.length + labels.without.length === 0) return null;
    return { priorities: priorities, labels: labels };
  }

  function hydrateSeededAutomations() {
    if (automationsHydrated) return;
    automationsHydrated = true;
    if (!Array.isArray(window.__mockAutomations)) return;
    window.__mockAutomations.forEach(function (row, index) {
      var seeded = Object.assign(
        { id: 'automation-seed-' + index, trigger: 'enter', position: index, enabled: true, condition: null, final_line: null, text_match_source: 'agent', filter: null, max_runs: null, created_at: now(), updated_at: now() },
        row,
        { config: Object.assign({}, row.config) },
      );
      // As the repository's read hands a row over: a Text match on a turn end
      // only, so a seeded enter row never shows one the app would drop. It may
      // sit beside an Agent evaluation (#872), as `conditionKindsAsStored` keeps both.
      seeded.final_line = seeded.trigger === 'turn_end' ? mockNormalizeTextMatch(seeded.final_line) : null;
      seeded.filter = mockNormalizeTaskFilter(seeded.filter);
      // Whose message the Text match reads: the user's only when it says so and has one.
      seeded.text_match_source = seeded.final_line !== null && seeded.text_match_source === 'user' ? 'user' : 'agent';
      automations.push(seeded);
    });
  }

  /**
   * Apply `window.__mockSwimlanePatches` ({ swimlaneId: Partial<Swimlane> }) to
   * the seeded columns, once, for the same load-order reason as the automations
   * above. A column field the sample install fixes for every lane
   * (`handoff_context`) is a per-scene patch rather than a dataset change,
   * because changing the dataset would move every docs figure already placed.
   */
  function hydrateSeededSwimlanePatches() {
    if (swimlanePatchesHydrated) return;
    swimlanePatchesHydrated = true;
    // The columns of the boards window.__mockProjectBoards adds. A field a seed
    // leaves out takes what a new column has.
    (window.__mockAddedSwimlanes || []).forEach(function (lane, index) {
      swimlanes.push(Object.assign({
        role: null, color: '#6b7280', icon: null, is_archived: false, is_ghost: false,
        permission_mode: null, permission_strategy: null, auto_spawn: false, auto_command: null,
        plan_exit_target_id: null, plan_approval: 'manual', agent_override: null,
        handoff_context: false, max_agents: null, position: index, created_at: new Date().toISOString(),
      }, lane));
    });
    var patches = window.__mockSwimlanePatches;
    if (!patches || typeof patches !== 'object') return;
    Object.keys(patches).forEach(function (swimlaneId) {
      var lane = swimlanes.find(function (row) { return row.id === swimlaneId; });
      if (lane) Object.assign(lane, patches[swimlaneId]);
    });
  }

  /** The `window.__mockTaskReports` entry for a task, or null; read when asked, for the load-order reason above. */
  function seededTaskReportSource(taskId) {
    var seeds = window.__mockTaskReports;
    if (!seeds || typeof seeds !== 'object' || !Object.prototype.hasOwnProperty.call(seeds, taskId)) return null;
    return seeds[taskId];
  }

  /**
   * A task's report from `window.__mockTaskReports` ({ taskId: TaskReport }), the whole record a
   * demo scene shows for one archived task, once, into taskReportCache. The seed is built against a
   * fixed instant, so every time in it moves by one offset that puts its Done move (`endedAt`) on
   * the archived row's own `archived_at`, the way every dataset time is an offset from boot. Its
   * summary is the row's own summary object (summaryCache), so the header strip and the Completed
   * Tasks row read the same figures. Until the archived row exists there is nothing to anchor on,
   * so the task gets the derived report and nothing is cached. A later read then still lands the
   * Done move on `archived_at`.
   */
  function hydrateSeededTaskReport(taskId) {
    var source = seededTaskReportSource(taskId);
    if (!source) return null;
    var row = archivedTasks.find(function (task) { return task.id === taskId; });
    if (!row || !row.archived_at) return null;
    var report = JSON.parse(JSON.stringify(source));
    var offsetMs = report.endedAt ? Date.parse(row.archived_at) - Date.parse(report.endedAt) : 0;
    function shift(value) {
      return typeof value === 'string' ? new Date(Date.parse(value) + offsetMs).toISOString() : value;
    }
    report.startedAt = shift(report.startedAt);
    report.endedAt = shift(report.endedAt);
    report.route.forEach(function (column) {
      column.visits.forEach(function (visit) { visit.startedAt = shift(visit.startedAt); });
    });
    report.conversations.forEach(function (conversation) {
      conversation.runs.forEach(function (run) { run.startedAt = shift(run.startedAt); });
    });
    report.backgroundCalls.forEach(function (call) { call.startedAt = shift(call.startedAt); });
    if (report.activity) {
      report.activity.bands.forEach(function (band) { band.startedAt = shift(band.startedAt); });
    }
    if (report.knowledge) {
      report.knowledge.commits.forEach(function (commit) { commit.committedAt = shift(commit.committedAt); });
    }
    report.summary = summaryCache[taskId] || null;
    taskReportCache[taskId] = report;
    return report;
  }

  /**
   * A task's annotation draft from `window.__mockBrowserAnnotationDrafts` ({ taskId: draft }), read
   * when the pane first asks, for the load-order reason above, and only while the task has no draft
   * of its own. Once per task: a draft the visitor cleared stays cleared.
   */
  function hydrateSeededAnnotationDraft(taskId) {
    if (annotationDraftsHydrated[taskId]) return;
    annotationDraftsHydrated[taskId] = true;
    var seeds = window.__mockBrowserAnnotationDrafts;
    if (!seeds || typeof seeds !== 'object' || !Object.prototype.hasOwnProperty.call(seeds, taskId)) return;
    if (browserAnnotationDrafts[taskId]) return;
    browserAnnotationDrafts[taskId] = JSON.parse(JSON.stringify(seeds[taskId]));
  }

  // Local artifacts (#1370), by task id. Seeded once from window.__mockLocalArtifacts
  // ({ taskId: LocalArtifact[] }) when a task is first asked for, then kept here.
  var localArtifactsByTask = {};
  var localArtifactListeners = [];
  var liveLinkEscapeListeners = [];
  // Dropped files the mock is "sending to a host", by import id, and who hears their progress.
  var artifactImportsInFlight = {};
  var artifactImportProgressListeners = [];
  // Publishes no agent has answered yet, and the windows listening for one to end.
  var artifactPublishesRunning = [];
  // The Publish buttons the page reported through showPublishButtons, as main keeps them per window.
  var artifactPublishButtonsShown = [];
  var artifactPublishEndedListeners = [];
  // No agent turn ends in a browser: a spec ends a send's build with
  // __mockEndArtifactBuild({ projectId, taskId, artifactId, sessionId }), the push main sends once
  // the turn that read the send ends (artifact-answer-turns.ts).
  var artifactBuildEndedListeners = [];
  if (typeof window !== 'undefined') {
    window.__mockEndArtifactBuild = function (event) {
      artifactBuildEndedListeners.slice().forEach(function (listener) { listener(event); });
    };
    window.__mockLiveLinkEscape = function (webContentsId) {
      liveLinkEscapeListeners.slice().forEach(function (listener) { listener(webContentsId); });
    };
  }
  function localArtifactsOf(taskId) {
    if (!Object.prototype.hasOwnProperty.call(localArtifactsByTask, taskId)) {
      var seeds = typeof window !== 'undefined' ? window.__mockLocalArtifacts : null;
      var seeded = seeds && typeof seeds === 'object' && Array.isArray(seeds[taskId]) ? seeds[taskId] : [];
      localArtifactsByTask[taskId] = JSON.parse(JSON.stringify(seeded));
    }
    return localArtifactsByTask[taskId];
  }
  function addMockOriginal(projectId, taskId, name, original) {
    var now = new Date().toISOString();
    var artifact = {
      id: 'mock-artifact-' + Math.random().toString(36).slice(2, 10),
      taskId: taskId,
      name: name,
      kind: 'page',
      original: original,
      versions: [],
      nextVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    localArtifactsOf(taskId).push(artifact);
    announceLocalArtifactChange(projectId, taskId, artifact.id);
    return JSON.parse(JSON.stringify(artifact));
  }
  // A link as main compares it (linkKey): URL.href, or the text as written when it does not parse.
  function mockLinkKey(link) {
    try { return new URL(String(link).trim()).href; } catch (_error) { return String(link); }
  }
  // The name the task gives the link, as main reads it from the task row, or null.
  function mockLinkNameOnTask(taskId, url) {
    var task = tasks.find(function (row) { return row.id === taskId; });
    var key = mockLinkKey(url);
    var row = ((task && task.artifacts) || []).find(function (entry) { return mockLinkKey(entry.url) === key; });
    var name = row && typeof row.name === 'string' ? row.name.trim() : '';
    return name === '' ? null : name;
  }
  function announceLocalArtifactChange(projectId, taskId, artifactId) {
    var changed = { projectId: projectId, taskId: taskId, artifactId: artifactId, version: null };
    localArtifactListeners.slice().forEach(function (listener) { listener(changed); });
  }
  // An agent's save of a new artifact, as main announces it. A test calls it.
  // Like main, it sends no `opens` for a task in a To Do column. `forceOpens`
  // sends one anyway, for a test of the renderer's own guard against it.
  if (typeof window !== 'undefined') {
    window.__mockAgentSavesArtifact = function (projectId, artifact, options) {
      var first = localArtifactsOf(artifact.taskId).length === 0;
      localArtifactsOf(artifact.taskId).push(artifact);
      var savingTask = tasks.find(function (candidate) { return candidate.id === artifact.taskId; });
      var savingLane = savingTask ? swimlanes.find(function (lane) { return lane.id === savingTask.swimlane_id; }) : undefined;
      var inTodo = !!savingLane && savingLane.role === 'todo';
      var changed = { projectId: projectId, taskId: artifact.taskId, artifactId: artifact.id, version: 1 };
      if (first && (!inTodo || (options && options.forceOpens))) changed.opens = true;
      localArtifactListeners.slice().forEach(function (listener) { listener(changed); });
    };
    // An agent's save of a new version of an artifact the task holds, as main announces it
    // (artifact-commands.ts announceSave): `artifact` is the whole record after the save, which
    // replaces the one held, and the change names the version saved. The web demo's seed calls it
    // where a recorded Send's reply saved.
    // A copy of `artifact` held in place of the task's record with its id, or added beside the rest.
    var holdArtifactRecord = function (artifact) {
      var held = localArtifactsOf(artifact.taskId);
      var index = held.findIndex(function (entry) { return entry.id === artifact.id; });
      var copy = JSON.parse(JSON.stringify(artifact));
      if (index < 0) held.push(copy);
      else held[index] = copy;
      return copy;
    };
    window.__mockAgentSavesVersion = function (projectId, artifact) {
      var copy = holdArtifactRecord(artifact);
      var saved = copy.versions.length ? copy.versions[copy.versions.length - 1].number : null;
      var changed = { projectId: projectId, taskId: artifact.taskId, artifactId: artifact.id, version: saved };
      localArtifactListeners.slice().forEach(function (listener) { listener(changed); });
    };
    // A record put back as it was, announced as main announces a removal (version null). The web
    // demo's seed calls it as a choreography's cut takes a Send's version back.
    window.__mockRestoreArtifact = function (projectId, artifact) {
      holdArtifactRecord(artifact);
      announceLocalArtifactChange(projectId, artifact.taskId, artifact.id);
    };
    // An agent's kangentic_artifact_open, as main announces it. A test calls it.
    // Main refuses the tool for a task in To Do or Done and announces nothing, so
    // a test never calls this for a task in either.
    window.__mockAgentShowsArtifact = function (projectId, taskId, artifactId, version) {
      var changed = { projectId: projectId, taskId: taskId, artifactId: artifactId, version: null, shows: { version: version } };
      localArtifactListeners.slice().forEach(function (listener) { listener(changed); });
    };
  }
  // A refusal main throws: the version named must be one the artifact holds, as the real handlers check.
  function keepLocalArtifactVersions(projectId, taskId, artifactId, version, keep) {
    var artifact = localArtifactsOf(taskId).find(function (entry) { return entry.id === artifactId; });
    if (!artifact) throw new Error('That artifact is gone.');
    if (!artifact.versions.some(function (entry) { return entry.number === version; })) throw new Error('That version is gone.');
    var kept = artifact.versions.filter(keep);
    // Main announces only what it removed: nothing older is no change.
    if (kept.length === artifact.versions.length) return;
    artifact.versions = kept;
    artifact.updatedAt = new Date().toISOString();
    announceLocalArtifactChange(projectId, taskId, artifactId);
  }

  // Test override conventions consumed below (set via addInitScript before this mock loads):
  //   - window.__mockLocalArtifacts: local artifacts by task id, served by localArtifacts.list
  //   - window.__mockArtifactViewers: the served viewer page and token per artifact id, which
  //     localArtifacts.urls answers with (the web demo's build writes it)
  //   - window.__mockBoardProfiles: pre-seeded BoardProfile[] for the open board
  //   - window.__mockBoardProfilesByProject: pre-seeded BoardProfile[] by project id
  //   - window.__mockAgentListOverrides: per-agent override of agents.list() entries
  //   - window.__mockAutomations: pre-seeded automation rows, hydrated on first automations.list()
  //   - window.__mockSwimlanePatches: per-column field overrides, applied on first swimlanes.list()
  //   - window.__mockAddedSwimlanes: columns to add, for the boards __mockProjectBoards names
  //   - window.__mockTaskReports: a whole completed task report by task id, served by
  //     sessions.getTaskReport (re-anchored onto the archived row, with its summary) and, when
  //     its summary is written, by knowledgeGraph.taskSummary
  //   - window.__mockBrowserAnnotationDrafts: a Browser pane's saved annotation draft by task id,
  //     served once by browser.loadAnnotations while the task has none of its own
  //   - window.__mockInitialExit: one session-exit push fired when sessions.onExit registers
  //   - window.__mockBoardConfigChanged: a projectId pushed once by boardConfig.onChanged, when the first board lane is drawn
  //   - window.__mockFolderPath: path returned by dialog.selectFolder() (consume-once)
  //   - window.__mockSelectFolderCancel: dialog.selectFolder() answers null, as a dismissed dialog does
  //   - window.__mockSelectFolderError: dialog.selectFolder() rejects with this message, as a dialog that fails to open does
  //   - window.__mockImportSourcesRemoveError: backlog.importSourcesRemove() rejects with this message (the id is still recorded)
  //   - window.__mockOpenedPaths: every path shell.openPath() was asked to open, in order
  //   - window.__mockDefaultAgentOverride: default_agent for the next project created
  //     via projects.create() or projects.openByPath(); cleared after first use
  //     (used by agent-tab-auth-warning.spec.ts to seed projects with kimi/opencode/etc.)
  // Updater test hooks (task #1264): installed eagerly here (not lazily inside
  // updater.onStatus) so `__mockFireUpdateStatus` exists even before any
  // renderer subscriber has registered. `__mockUpdateStatus` is what
  // updater.getStatus() answers, kept in step with every fire, as main's is.
  // The quiet default is an install that checked and found nothing newer.
  window.__mockUpdateStatus = window.__mockUpdateStatus || { phase: 'up-to-date', passwordRequired: false, supported: true };
  window.__mockUpdateStatusListeners = [];
  window.__mockFireUpdateStatus = function (status) {
    window.__mockUpdateStatus = status;
    var listeners = window.__mockUpdateStatusListeners.slice();
    listeners.forEach(function (fn) { fn(status); });
  };
  // What updater.getReleaseHistory() answers. A spec seeds releases (newest
  // first, { version, publishedAt, body }) or sets `{ ok: false }` for a failed load.
  window.__mockReleaseHistory = window.__mockReleaseHistory || { ok: true, releases: [] };

  // Announcements test hooks: installed eagerly for the same reason as the
  // update-downloaded hooks above. `__mockFireAnnouncementsChanged(active,
  // history)` pushes `{ history }`, as main does, and updates
  // `__mockAnnouncementHistory` so a later getHistory() (e.g. an HMR resync)
  // returns the same list. History defaults to one unread archive entry per
  // active announcement, which is what a real poll produces, so a spec only
  // passes it explicitly to test expired or already-read entries.
  window.__mockAnnouncementHistory = [];
  // Every announcements.markRead(id) call, in order. Lets a spec assert the
  // durable write was attempted even when the renderer's local history copy
  // had nothing to stamp.
  window.__mockAnnouncementMarkReadCalls = [];
  window.__mockAnnouncementsChangedListeners = [];
  window.__mockFireAnnouncementsChanged = function (active, history) {
    window.__mockAnnouncementHistory = history || active.map(function (announcement) {
      return { announcement: announcement, firstSeenAt: new Date().toISOString(), readAt: null };
    });
    var payload = { history: window.__mockAnnouncementHistory };
    var listeners = window.__mockAnnouncementsChangedListeners.slice();
    listeners.forEach(function (fn) { fn(payload); });
  };

  // MCP connection hooks (the MCP connection row and the session-start toast).
  // `__mockMcpConnection` is what checkConnection answers, a real answer by
  // default; a spec sets it to `{ connected: false, error }` for the failed
  // row, or a function of the request to hold or count calls.
  // `__mockFireMcpConnectionFailed(error)` sends the once-per-run push.
  window.__mockMcpConnection = { connected: true };
  window.__mockMcpConnectionCalls = [];
  window.__mockMcpConnectionFailedListeners = [];
  window.__mockFireMcpConnectionFailed = function (error) {
    var listeners = window.__mockMcpConnectionFailedListeners.slice();
    listeners.forEach(function (fn) { fn({ error: error }); });
  };

  // Notification-click test hook (App.tsx's `notifications.onClicked` handler,
  // including the isCommandTerminal branch). Installed eagerly for the same
  // reason as the update-downloaded hooks above. Unlike that hook, this one
  // throws when fired with no listener registered: firing before App.tsx has
  // mounted and subscribed would otherwise silently no-op into a confusing
  // "nothing happened" failure downstream.
  window.__mockNotificationClickListeners = [];
  window.__mockFireNotificationClicked = function (projectId, taskId) {
    var listeners = window.__mockNotificationClickListeners.slice();
    if (listeners.length === 0) {
      throw new Error('__mockFireNotificationClicked called with no onClicked listener registered');
    }
    listeners.forEach(function (fn) { fn(projectId, taskId); });
  };

  // Board sign-ins (Asana, Jira), answered by each provider's own authStatus and
  // changed by its connect call. Presets are read on every call so a spec can set
  // them after the mock loads:
  //   - window.__mockAsanaPreset: { state: { connected, email }, invalidToken, email }
  //   - window.__mockJiraPreset: { sites: { 'acme.atlassian.net': { method, email, username, account } },
  //       deployments: { host: 'cloud' | 'datacenter' }, rejectSecret, connectResult }
  //   - window.__mockJiraConnectHook: function (input) { return promise | undefined; } holds jira.connect
  //       until the returned promise settles (see __mockJiraDetectSiteHook for detectSite).
  var mockBoardAuth = {
    asana: { connected: false, email: undefined },
    jiraSites: {},
    // The resolver of a Sign in with Atlassian still waiting on the "browser".
    jiraPendingSignIn: null,
    jiraPreset: function () {
      return (typeof window !== 'undefined' && window.__mockJiraPreset) || {};
    },
    // The host a site field, a link or a saved repository names ('' for typed JQL).
    jiraHost: function (text) {
      var value = typeof text === 'string' ? text.trim() : '';
      if (value.indexOf('::') >= 0) value = value.slice(0, value.indexOf('::'));
      if (!value) return '';
      // Matches the adapter's own rule: a dotted host, or a dotless one with a port or `localhost`.
      var looksLikeLink = /^https?:\/\//i.test(value) || (!/\s/.test(value) && /^(?:[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?|[a-z0-9-]+:\d+|localhost)(\/|$)/i.test(value));
      if (!looksLikeLink) return '';
      return value.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
    },
    jiraDeployment: function (host) {
      var deployments = mockBoardAuth.jiraPreset().deployments || {};
      if (deployments[host]) return deployments[host];
      return /\.atlassian\.net$/.test(host) ? 'cloud' : 'datacenter';
    },
    jiraConnected: function () {
      return Object.assign({}, mockBoardAuth.jiraPreset().sites || {}, mockBoardAuth.jiraSites);
    },
    jiraStatus: function (target) {
      var sites = mockBoardAuth.jiraConnected();
      var hosts = Object.keys(sites);
      var host = mockBoardAuth.jiraHost(target);
      var statusFor = function (siteHost) {
        var saved = sites[siteHost];
        return {
          connected: true,
          site: 'https://' + siteHost,
          account: saved.account,
          prefill: { site: siteHost, method: saved.method, email: saved.email, username: saved.username },
        };
      };
      if (!target || !String(target).trim()) return hosts.length > 0 ? { connected: true } : { connected: false, reason: 'none' };
      if (!host) {
        if (hosts.length === 1) return statusFor(hosts[0]);
        if (hosts.length === 0) return { connected: false, reason: 'none' };
        return { connected: false, reason: 'ambiguous-site' };
      }
      if (!sites[host]) return { connected: false, reason: 'none', site: 'https://' + host, prefill: { site: host } };
      return statusFor(host);
    },
  };

  window.electronAPI = {
    projects: {
      list: async function () {
        // Row COPIES, as getCurrent returns: the store holds what this returns, and
        // handing out the live rows would let setDefault* (which mutates in place)
        // refresh the renderer's list behind its back, masking a stale-list bug.
        return projects
          .map(function (projectRow) { return Object.assign({}, projectRow); })
          .sort(function (firstProject, secondProject) { return firstProject.position - secondProject.position; });
      },
      create: async function (input) {
        // Shift existing projects down
        projects.forEach(function (p) { p.position = p.position + 1; });
        var defaultAgentOverride = window.__mockDefaultAgentOverride;
        if (defaultAgentOverride) window.__mockDefaultAgentOverride = null;
        var projectId = uuid();
        var project = {
          id: projectId,
          name: input.name,
          // A remote project (#913) lives on a host; main gives it a local shell folder in place of a path.
          path: input.remote ? '/mock/remote-projects/' + projectId : input.path,
          remote: input.remote || null,
          github_url: input.github_url || null,
          default_agent: defaultAgentOverride || 'claude',
          default_model: null,
          default_effort: null,
          group_id: null,
          position: 0,
          last_opened: now(),
          created_at: now(),
        };
        projects.push(project);
        // Clone settings from the last modified project (or global defaults)
        projectConfigs[project.path] = getLastProjectDefaults(project.path);
        return Object.assign({}, project);
      },
      // window.__mockProjectDeleteThrow = 'message': the delete fails and the project stays.
      // window.__mockProjectFolderLeft = { path, reported, blockedPath? }: main could not remove the project's folder.
      // window.__mockProjectDeleteDeferred = true: the project goes at once and the answer waits for
      // window.__mockProjectDeleteResolve(), as it does while another program holds the folder.
      delete: async function (id) {
        if (typeof window !== 'undefined' && window.__mockProjectDeleteThrow) {
          var deleteError = window.__mockProjectDeleteThrow;
          window.__mockProjectDeleteThrow = null;
          throw new Error(deleteError);
        }
        var deletedProject = projects.find(function (p) { return p.id === id; });
        projects = projects.filter(function (p) {
          return p.id !== id;
        });
        // Reindex positions to keep contiguous
        projects.sort(function (a, b) { return a.position - b.position; });
        projects.forEach(function (p, i) { p.position = i; });
        if (deletedProject) {
          delete projectConfigs[deletedProject.path];
        }
        if (currentProjectId === id) {
          currentProjectId = null;
          tasks = [];
          swimlanes = [];
          archivedTasks = [];
          actions = [];
          automations = [];
          automationRuns = [];
          sessions = [];
          attachments = [];
        }
        if (typeof window === 'undefined') return { folderLeft: null };
        if (window.__mockProjectDeleteDeferred) {
          window.__mockProjectDeleteDeferred = false;
          await new Promise(function (resolve) { window.__mockProjectDeleteResolve = resolve; });
        }
        var folderLeft = window.__mockProjectFolderLeft || null;
        window.__mockProjectFolderLeft = null;
        return { folderLeft: folderLeft };
      },
      // Call log for test assertions (mirrors clipboard.__writeTextCalls). Reset
      // with window.electronAPI.projects.__openCalls.length = 0.
      __openCalls: [],
      open: async function (id) {
        window.electronAPI.projects.__openCalls.push(id);
        currentProjectId = id;
        // Create default swimlanes for this project if none exist
        if (swimlanes.length === 0) {
          swimlanes = DEFAULT_SWIMLANES.map(function (s, i) {
            return Object.assign({}, s, {
              id: uuid(),
              position: i,
              created_at: now(),
            });
          });
          // Resolve plan_exit_target_id placeholder: Planning → Executing
          var planningLane = swimlanes.find(function (s) { return s.name === 'Planning'; });
          var executingLane = swimlanes.find(function (s) { return s.name === 'Executing'; });
          if (planningLane && executingLane) {
            planningLane.plan_exit_target_id = executingLane.id;
          }
        }
        tasks = tasks; // keep existing tasks
        archivedTasks = archivedTasks;
        // Untagged fixture tasks follow the open project, so its paused cards move with it.
        pushMockPausedTasks();
      },
      getCurrent: async function () {
        if (!currentProjectId) return null;
        var found = projects.find(function (p) {
          return p.id === currentProjectId;
        });
        // Return a new object each time so Zustand's reference equality check
        // detects field mutations (e.g. default_agent changes after setDefaultAgent).
        return found ? Object.assign({}, found) : null;
      },
      openByPath: async function (projectPath, overrides) {
        var name = (overrides && overrides.name) || basenameOf(projectPath) || 'project';
        var existing = projects.find(function (p) { return p.path === projectPath; });
        if (existing) {
          currentProjectId = existing.id;
          return Object.assign({}, existing);
        }
        // Shift existing projects down
        projects.forEach(function (p) { p.position = p.position + 1; });
        var defaultAgentOverride = window.__mockDefaultAgentOverride;
        if (defaultAgentOverride) window.__mockDefaultAgentOverride = null;
        var project = {
          id: uuid(),
          name: name,
          path: projectPath,
          github_url: null,
          default_agent: (overrides && overrides.defaultAgent) || defaultAgentOverride || 'claude',
          default_model: null,
          default_effort: null,
          group_id: null,
          position: 0,
          last_opened: now(),
          created_at: now(),
        };
        projects.push(project);
        // Clone settings from the last modified project (or global defaults)
        projectConfigs[project.path] = getLastProjectDefaults(project.path);
        currentProjectId = project.id;
        if (swimlanes.length === 0) {
          swimlanes = DEFAULT_SWIMLANES.map(function (s, i) {
            return Object.assign({}, s, { id: uuid(), position: i, created_at: now() });
          });
          // Resolve plan_exit_target_id placeholder: Planning → Executing
          var planLane = swimlanes.find(function (s) { return s.name === 'Planning'; });
          var execLane = swimlanes.find(function (s) { return s.name === 'Executing'; });
          if (planLane && execLane) {
            planLane.plan_exit_target_id = execLane.id;
          }
        }
        return Object.assign({}, project);
      },
      probePath: async function (projectPath) {
        // Test hook: window.__mockProbePathOverrides merges over the defaults
        // (e.g. { isGitRepo: false } to exercise the non-git-folder warning).
        var overrides = window.__mockProbePathOverrides || {};
        var name = basenameOf(projectPath) || 'project';
        var existing = projects.find(function (p) { return p.path === projectPath; });
        var defaults = {
          exists: true,
          isDirectory: true,
          isGitRepo: true,
          isInsideWorktree: false,
          hasCommits: true,
          currentBranch: 'main',
          suggestedName: name,
          alreadyRegisteredProjectId: existing ? existing.id : null,
        };
        return Object.assign({}, defaults, overrides);
      },
      // Takes the folder path it ignores, matching the real signature the way `detect` and
      // `selectFolder` do, so a spec can assert WHICH path git setup was attempted on.
      ensureGit: async function (folderPath) {
        // Test hook: window.__mockEnsureGitResult overrides the outcome, so a spec can
        // exercise the "git could not be set up" warning without a real filesystem.
        // Records calls so a spec can assert git setup was attempted at all.
        window.__mockEnsureGitCalls = (window.__mockEnsureGitCalls || 0) + 1;
        window.__mockEnsureGitLastPath = folderPath;
        if (window.__mockEnsureGitResult) return window.__mockEnsureGitResult;
        // created:false by default - "the folder was already a repo", the common case and
        // the only one that raises no toast. Defaulting to created:true meant every spec
        // that calls createProject() got the "Started a git repo in this folder" info toast,
        // which broke unrelated specs asserting on a single `toast` testid. A spec that
        // wants the freshly-created path sets __mockEnsureGitResult explicitly.
        return { ok: true, created: false, error: null };
      },
      searchEntries: async function (input) {
        var normalizedQuery = normalizeEntryQuery(input.query);
        var limit = Math.max(0, Math.floor(input.limit || 0));
        var ranked = MOCK_PROJECT_ENTRIES.map(function (entry) {
          return { entry: entry, score: scoreMockProjectEntry(entry, normalizedQuery) };
        }).filter(function (candidate) {
          return candidate.score !== null;
        }).sort(function (left, right) {
          if (left.score !== right.score) return left.score - right.score;
          return left.entry.path.localeCompare(right.entry.path);
        });

        return {
          entries: ranked.slice(0, limit).map(function (candidate) { return candidate.entry; }),
          truncated: ranked.length > limit,
        };
      },
      reorder: async function (ids) {
        ids.forEach(function (id, i) {
          var idx = projects.findIndex(function (p) {
            return p.id === id;
          });
          if (idx >= 0) projects[idx].position = i;
        });
      },
      rename: async function (id, name) {
        var idx = projects.findIndex(function (p) { return p.id === id; });
        if (idx >= 0) {
          projects[idx].name = name;
          return Object.assign({}, projects[idx]);
        }
        throw new Error('Project not found: ' + id);
      },
      setDefaultAgent: async function (id, agentName) {
        var idx = projects.findIndex(function (p) { return p.id === id; });
        if (idx >= 0) {
          projects[idx].default_agent = agentName;
          return Object.assign({}, projects[idx]);
        }
        throw new Error('Project not found: ' + id);
      },
      setDefaultModel: async function (id, model) {
        var idx = projects.findIndex(function (p) { return p.id === id; });
        if (idx >= 0) {
          projects[idx].default_model = model;
          return Object.assign({}, projects[idx]);
        }
        throw new Error('Project not found: ' + id);
      },
      setDefaultEffort: async function (id, effort) {
        var idx = projects.findIndex(function (p) { return p.id === id; });
        if (idx >= 0) {
          projects[idx].default_effort = effort;
          return Object.assign({}, projects[idx]);
        }
        throw new Error('Project not found: ' + id);
      },
      setGroup: async function (projectId, groupId) {
        var idx = projects.findIndex(function (p) { return p.id === projectId; });
        if (idx >= 0) projects[idx].group_id = groupId;
      },
      relocate: async function (id, newPath, _options) {
        var duplicate = projects.find(function (p) { return p.id !== id && p.path === newPath; });
        if (duplicate) {
          throw new Error('Another project ("' + duplicate.name + '") already points at ' + newPath);
        }
        var idx = projects.findIndex(function (p) { return p.id === id; });
        if (idx >= 0) {
          projects[idx].path = newPath;
          return { project: Object.assign({}, projects[idx]), warnings: [] };
        }
        throw new Error('Project not found: ' + id);
      },
      onMoveProgress: function (callback) {
        // Tests drive determinate copy progress via
        // `window.__mockFireProjectMoveProgress(progress)`.
        if (!window.__mockProjectMoveProgressListeners) {
          window.__mockProjectMoveProgressListeners = [];
        }
        window.__mockProjectMoveProgressListeners.push(callback);
        if (!window.__mockFireProjectMoveProgress) {
          window.__mockFireProjectMoveProgress = function (progress) {
            var listeners = (window.__mockProjectMoveProgressListeners || []).slice();
            listeners.forEach(function (fn) { fn(progress); });
          };
        }
        return function () {
          var listeners = window.__mockProjectMoveProgressListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onPathMissing: function (callback) {
        // Tests can fire the startup missing-path push via
        // `window.__mockFireProjectPathMissing(projectId)`.
        if (!window.__mockProjectPathMissingListeners) {
          window.__mockProjectPathMissingListeners = [];
        }
        window.__mockProjectPathMissingListeners.push(callback);
        if (!window.__mockFireProjectPathMissing) {
          window.__mockFireProjectPathMissing = function (projectId) {
            var project = projects.find(function (p) { return p.id === projectId; });
            if (!project) return;
            var listeners = (window.__mockProjectPathMissingListeners || []).slice();
            listeners.forEach(function (fn) { fn(project); });
          };
        }
        return function () {
          var listeners = window.__mockProjectPathMissingListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onListChanged: function (callback) {
        // Tests can fire the project-list-changed push via
        // `window.__mockFireProjectListChanged()`. Carries no payload; the
        // renderer is expected to refetch `list()` / `getCurrent()`.
        if (!window.__mockProjectListChangedListeners) {
          window.__mockProjectListChangedListeners = [];
        }
        window.__mockProjectListChangedListeners.push(callback);
        if (!window.__mockFireProjectListChanged) {
          window.__mockFireProjectListChanged = function () {
            var listeners = (window.__mockProjectListChangedListeners || []).slice();
            listeners.forEach(function (fn) { fn(); });
          };
        }
        return function () {
          var listeners = window.__mockProjectListChangedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      // The sidebar's paused counts (mockPausedTasksByProject above). A spec
      // changes them by firing a session status or removal, or by moving a task,
      // and can force a push with window.__mockFirePausedTasksChanged().
      pausedTasks: async function () {
        var pausedTasks = mockPausedTasksByProject();
        lastPausedTasksJson = JSON.stringify(pausedTasks);
        return pausedTasks;
      },
      onPausedTasksChanged: function (callback) {
        pausedTasksListeners.push(callback);
        if (!window.__mockFirePausedTasksChanged) {
          window.__mockFirePausedTasksChanged = function () {
            lastPausedTasksJson = null;
            pushMockPausedTasks();
          };
        }
        return function () {
          var index = pausedTasksListeners.indexOf(callback);
          if (index >= 0) pausedTasksListeners.splice(index, 1);
        };
      },
      onWorktreeFolderLeft: function (callback) {
        // Tests fire this via window.__mockFireWorktreeFolderLeft(folderLeft).
        if (!window.__mockWorktreeFolderLeftListeners) window.__mockWorktreeFolderLeftListeners = [];
        window.__mockWorktreeFolderLeftListeners.push(callback);
        window.__mockFireWorktreeFolderLeft = function (folderLeft) {
          window.__mockWorktreeFolderLeftListeners.slice().forEach(function (listener) { listener(folderLeft); });
        };
        return function () {
          var index = window.__mockWorktreeFolderLeftListeners.indexOf(callback);
          if (index !== -1) window.__mockWorktreeFolderLeftListeners.splice(index, 1);
        };
      },
      onAutoOpened: function (callback) {
        // Tests can fire the programmatic auto-open path via
        // `window.__mockFireProjectAutoOpened(projectId)`. Useful for
        // exercising the project-switch effect without going through
        // the sidebar (which a modal dialog backdrop would intercept).
        if (!window.__mockProjectAutoOpenListeners) {
          window.__mockProjectAutoOpenListeners = [];
        }
        window.__mockProjectAutoOpenListeners.push(callback);
        if (!window.__mockFireProjectAutoOpened) {
          window.__mockFireProjectAutoOpened = function (projectId) {
            var project = projects.find(function (p) { return p.id === projectId; });
            if (!project) return;
            // Mirror PROJECT_OPEN's main-side bookkeeping so the
            // renderer sees the new currentProject after onAutoOpened.
            currentProjectId = projectId;
            var listeners = (window.__mockProjectAutoOpenListeners || []).slice();
            listeners.forEach(function (fn) { fn(project); });
          };
        }
        return function () {
          var listeners = window.__mockProjectAutoOpenListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    },

    projectBoards: {
      list: async function () {
        hydrateSeededSwimlanePatches();
        return mockBoardsByProject();
      },
      onChanged: function (callback) {
        projectBoardsListeners.push(callback);
        window.__mockFireProjectBoardsChanged = pushMockProjectBoards;
        return function () {
          var index = projectBoardsListeners.indexOf(callback);
          if (index >= 0) projectBoardsListeners.splice(index, 1);
        };
      },
      create: async function (projectId, input) {
        var boards = mockBoardsOf(projectId);
        var name = mockFreeBoardName(projectId, input.name);
        var namedFirstBoard = boards[0].name === null;
        if (namedFirstBoard) boards[0].name = 'Default';
        var board = { id: uuid(), name: name, is_home: false };
        var source = input.sourceBoardId ? mockLanesOfBoard(projectId, input.sourceBoardId) : [];
        var idBySourceId = {};
        source.forEach(function (lane) { idBySourceId[lane.id] = uuid(); });
        var lanes = input.sourceBoardId
          ? source.map(function (lane) {
            return Object.assign({}, lane, { id: idBySourceId[lane.id], plan_exit_target_id: idBySourceId[lane.plan_exit_target_id] || null });
          })
          : DEFAULT_SWIMLANES
            .filter(function (lane) { return lane.role; })
            .map(function (lane, position) { return Object.assign({}, lane, { id: uuid(), position: position }); });
        lanes.sort(function (left, right) { return left.position - right.position; }).forEach(function (lane, position) {
          swimlanes.push(Object.assign(lane, { projectId: projectId, board_id: board.id, position: position, created_at: now() }));
        });
        boards.push(board);
        pushMockProjectBoards();
        return {
          board: { id: board.id, name: name, position: boards.length - 1, is_home: false, created_at: now() },
          namedFirstBoard: namedFirstBoard,
          notes: [],
          notSavedReason: null,
        };
      },
      rename: async function (projectId, boardId, name) {
        var boards = mockBoardsOf(projectId);
        var index = boards.findIndex(function (board) { return board.id === boardId; });
        if (index < 0) throw new Error('This board no longer exists.');
        boards[index].name = mockFreeBoardName(projectId, name, boardId);
        pushMockProjectBoards();
        return {
          board: { id: boardId, name: boards[index].name, position: index, is_home: boards[index].is_home, created_at: now() },
          notSavedReason: null,
        };
      },
      reorder: async function (projectId, boardIds) {
        var boards = mockBoardsOf(projectId);
        if (boardIds.length !== boards.length || boards.some(function (board) { return boardIds.indexOf(board.id) < 0; })) {
          throw new Error('The new order must list every board of the project once.');
        }
        boards.sort(function (left, right) { return boardIds.indexOf(left.id) - boardIds.indexOf(right.id); });
        pushMockProjectBoards();
        return { notSavedReason: null };
      },
      delete: async function (projectId, boardId) {
        var boards = mockBoardsOf(projectId);
        if (boards.length <= 1) return { deleted: false, block: { kind: 'last-board' }, deletedTaskCount: 0 };
        var doomed = mockTasksOfBoard(projectId, boardId);
        var working = doomed.filter(function (task) {
          return sessions.some(function (session) { return session.taskId === task.id && LIVE_SESSION_STATUSES.indexOf(session.status) >= 0; });
        });
        if (working.length > 0) {
          return {
            deleted: false,
            deletedTaskCount: 0,
            block: { kind: 'agents', tasks: working.map(function (task) { return { displayId: task.display_id, title: task.title }; }) },
          };
        }
        var titles = window.__mockUnfinishedWorkflowsOnBoard ? window.__mockUnfinishedWorkflowsOnBoard(projectId, boardId, doomed) : [];
        if (titles.length > 0) return { deleted: false, block: { kind: 'workflows', titles: titles }, deletedTaskCount: 0 };
        var laneIds = mockLanesOfBoard(projectId, boardId).map(function (lane) { return lane.id; });
        var wasHome = boardId === mockHomeBoardIdOf(projectId);
        tasks = tasks.filter(function (task) { return doomed.indexOf(task) < 0; });
        swimlanes = swimlanes.filter(function (lane) { return laneIds.indexOf(lane.id) < 0; });
        projectBoards[projectId] = boards.filter(function (board) { return board.id !== boardId; });
        if (wasHome) projectBoards[projectId][0].is_home = true;
        pushMockProjectBoards();
        return { deleted: true, notSavedReason: null };
      },
    },

    projectGroups: {
      list: async function () {
        return projectGroups.slice().sort(function (a, b) { return a.position - b.position; });
      },
      create: async function (input) {
        var maxPos = projectGroups.reduce(function (max, g) { return Math.max(max, g.position); }, -1);
        var group = {
          id: uuid(),
          name: input.name,
          position: maxPos + 1,
          is_collapsed: false,
        };
        projectGroups.push(group);
        return group;
      },
      update: async function (id, name) {
        var idx = projectGroups.findIndex(function (g) { return g.id === id; });
        if (idx < 0) throw new Error('Project group not found: ' + id);
        projectGroups[idx] = Object.assign({}, projectGroups[idx], { name: name });
        return projectGroups[idx];
      },
      delete: async function (id) {
        // Ungroup projects
        projects.forEach(function (p) {
          if (p.group_id === id) p.group_id = null;
        });
        projectGroups = projectGroups.filter(function (g) { return g.id !== id; });
        // Reindex positions
        projectGroups.sort(function (a, b) { return a.position - b.position; });
        projectGroups.forEach(function (g, i) { g.position = i; });
      },
      reorder: async function (ids) {
        ids.forEach(function (id, i) {
          var idx = projectGroups.findIndex(function (g) { return g.id === id; });
          if (idx >= 0) projectGroups[idx].position = i;
        });
      },
      setCollapsed: async function (id, collapsed) {
        var idx = projectGroups.findIndex(function (g) { return g.id === id; });
        if (idx >= 0) projectGroups[idx].is_collapsed = collapsed;
      },
    },

    tasks: {
      // Call log for test assertions; see the `update` hook below for what is
      // captured. Reset between tests via
      // window.electronAPI.tasks.__updateCalls.length = 0.
      __updateCalls: [],
      list: async function () {
        // Fixture tasks tagged with a projectId are scoped to the current project
        // (mirrors the real per-project DBs, where switching projects swaps the
        // whole task set). Untagged tasks are returned for every project, so the
        // many single-project specs that never set a projectId are unaffected.
        var visible = tasks.filter(belongsToCurrentProject);
        // withAttachmentCounts copies each row (Object.assign), so this payload
        // is a genuine snapshot of the board AT CALL TIME and cannot be mutated
        // by a later move.
        var payload = withAttachmentCounts(visible);
        // Test hook: hold THIS call's response until __mockReleaseTaskList().
        // Snapshot-at-call-time is the load-bearing property. The stale-reload
        // bug IS a payload computed before a write and delivered after it, so a
        // hold that recomputed lazily on release would report the post-write
        // board and pass vacuously against the buggy code.
        if (window.__mockHoldNextTaskList) {
          window.__mockHoldNextTaskList = false;
          return new Promise(function (resolve) {
            window.__mockReleaseTaskList = function () { resolve(payload); };
          });
        }
        return payload;
      },
      create: async function (input) {
        // Test hook: count create IPC calls so specs can verify a double-submit
        // (double-click / Enter-then-click) does not fire a second create.
        // Read via window.__mockTaskCreateCallCount.
        if (typeof window !== 'undefined') {
          window.__mockTaskCreateCallCount = (window.__mockTaskCreateCallCount || 0) + 1;
        }

        // Test hook: make tasks.create() return a controlled promise so the test
        // can observe the in-flight (submitting) state before the IPC resolves.
        // Set window.__mockTaskCreateDeferred = true before calling; the promise
        // hangs until window.__mockTaskCreateResolve() is called.
        if (typeof window !== 'undefined' && window.__mockTaskCreateDeferred) {
          window.__mockTaskCreateDeferred = false;
          var createResolveRef;
          var createPending = new Promise(function (resolve) { createResolveRef = resolve; });
          window.__mockTaskCreateResolve = createResolveRef;
          await createPending;
        }

        var sameColumn = tasks.filter(function (t) {
          return t.swimlane_id === input.swimlane_id;
        });
        var task = buildTaskRow(input, sameColumn.length);
        var taskId = task.id;
        tasks.push(task);
        // Process pending attachments
        if (input.pendingAttachments) {
          input.pendingAttachments.forEach(function (att) {
            attachments.push({
              id: uuid(),
              task_id: taskId,
              filename: att.filename,
              file_path: '/mock/attachments/' + att.filename,
              media_type: att.media_type,
              size_bytes: att.data ? att.data.length : 0,
              created_at: now(),
            });
          });
        }
        return withAttachmentCount(task);
      },
      update: async function (input) {
        // Test hook: count update IPC calls so specs can verify a double-submit
        // (double-click / rapid keyboard activation) does not fire a second save.
        // Read via window.__mockTaskUpdateCallCount.
        if (typeof window !== 'undefined') {
          window.__mockTaskUpdateCallCount = (window.__mockTaskUpdateCallCount || 0) + 1;
        }

        // Test hook: call log of the raw update payload, so a spec can assert
        // which keys were (or were NOT) sent - e.g. that the override fields
        // (agent_override/model_override/effort_override/permission_mode/
        // profile_id/run_mode) are omitted entirely when the save gate hides
        // them (active session / archived task), rather than merely sent with
        // an unchanged value. A shallow copy is pushed so later mutation of
        // `input` by the caller can't retroactively change a captured entry.
        // Reset between tests via window.electronAPI.tasks.__updateCalls.length = 0.
        if (typeof window !== 'undefined') {
          window.electronAPI.tasks.__updateCalls.push(Object.assign({}, input));
        }

        // Test hook: make tasks.update() return a controlled promise so the test
        // can observe the in-flight (saving) state before the IPC resolves.
        // Set window.__mockTaskUpdateDeferred = true before calling; the promise
        // hangs until window.__mockTaskUpdateResolve() is called.
        if (typeof window !== 'undefined' && window.__mockTaskUpdateDeferred) {
          window.__mockTaskUpdateDeferred = false;
          var updateResolveRef;
          var updatePending = new Promise(function (resolve) { updateResolveRef = resolve; });
          window.__mockTaskUpdateResolve = updateResolveRef;
          await updatePending;
        }

        var idx = tasks.findIndex(function (t) {
          return t.id === input.id;
        });
        if (idx >= 0) {
          var holdWorkflowTitle = input.automations_disabled === true && tasks[idx].workflow_id
            ? window.__mockOpenWorkflowTitle(tasks[idx].workflow_id)
            : null;
          if (holdWorkflowTitle !== null) {
            throw new Error('#' + tasks[idx].display_id + ' is in ' + holdWorkflowTitle + ', so its automations cannot be paused. To review its plan, set planApproval to manual. To wait on something outside, end a turn on the "Needs owner:" line. If it must never start on its own, leave it out of the workflow. To stop work, pause the workflow.');
          }
          var previousTask = tasks[idx];
          var taskPatch = Object.assign({}, input);
          delete taskPatch.artifactChanges;
          delete taskPatch.issueLinkChanges;
          var updatedTask = Object.assign({}, previousTask, taskPatch, { updated_at: now() });
          if (input.issueLinkChanges) {
            // Removes, then adds after the last, skipping a url already linked: the repository's order. The repository also matches an Azure DevOps work item's two urls, which this does not.
            var removeUrls = input.issueLinkChanges.remove || [];
            var nextIssueLinks = (previousTask.issue_links || []).filter(function (link) {
              return removeUrls.indexOf(link.url) === -1;
            });
            (input.issueLinkChanges.add || []).forEach(function (link) {
              if (!nextIssueLinks.some(function (existing) { return existing.url === link.url; })) {
                nextIssueLinks.push(Object.assign({}, link));
              }
            });
            updatedTask.issue_links = nextIssueLinks;
          }
          var nextArtifacts = previousTask.artifacts || [];
          if (input.artifactChanges) {
            nextArtifacts = applyMockArtifactChanges(
              Object.assign({}, updatedTask, { artifacts: nextArtifacts }),
              input.artifactChanges,
              input.artifactChanges.source || 'user',
            );
          }
          if (input.description !== undefined && input.description !== previousTask.description) {
            nextArtifacts = applyMockArtifactChanges(
              Object.assign({}, updatedTask, { artifacts: nextArtifacts }),
              { add: detectedArtifactLinks(input.description).map(function (url) { return { url: url }; }) },
              'detected',
            );
          }
          updatedTask.artifacts = nextArtifacts;
          tasks[idx] = updatedTask;
          return tasks[idx];
        }
        var aidx = archivedTasks.findIndex(function (t) {
          return t.id === input.id;
        });
        if (aidx >= 0) {
          archivedTasks[aidx] = Object.assign({}, archivedTasks[aidx], input, {
            updated_at: now(),
          });
          return archivedTasks[aidx];
        }
        throw new Error('Task not found: ' + input.id);
      },
      delete: async function (id) {
        // Test hook: increment a per-id IPC call counter so specs can verify
        // that rapid repeats don't spawn extra IPC calls. Read via
        // window.__mockTaskDeleteCallCount[id].
        if (typeof window !== 'undefined') {
          if (!window.__mockTaskDeleteCallCount) window.__mockTaskDeleteCallCount = {};
          window.__mockTaskDeleteCallCount[id] = (window.__mockTaskDeleteCallCount[id] || 0) + 1;
        }

        // Test hook: simulate a main-process failure (e.g. worktree cleanup
        // throws). Real main process leaves the DB row in place before
        // throwing, so the mock also leaves arrays unchanged and throws.
        // Set window.__mockTaskDeleteThrow = 'error message' before calling.
        if (typeof window !== 'undefined' && window.__mockTaskDeleteThrow) {
          var throwMsg = window.__mockTaskDeleteThrow;
          window.__mockTaskDeleteThrow = null;
          throw new Error(throwMsg);
        }

        // Test hook: make tasks.delete() return a controlled promise so the
        // test can observe the optimistic state before the IPC resolves.
        // Set window.__mockTaskDeleteDeferred = true before calling; the
        // promise hangs until window.__mockTaskDeleteResolve() is called.
        if (typeof window !== 'undefined' && window.__mockTaskDeleteDeferred) {
          window.__mockTaskDeleteDeferred = false;
          var resolveRef;
          var pending = new Promise(function (res) { resolveRef = res; });
          window.__mockTaskDeleteResolve = resolveRef;
          await pending;
        }

        tasks = tasks.filter(function (t) {
          return t.id !== id;
        });
        archivedTasks = archivedTasks.filter(function (t) {
          return t.id !== id;
        });
        attachments = attachments.filter(function (a) {
          return a.task_id !== id;
        });
      },
      move: async function (input, projectId) {
        // Record the projectId the renderer stamped (captured at interaction
        // time) so cross-project tests can assert the move routed to the right
        // project even after a mid-flight switch. `undefined` is normalized to
        // null so an unstamped legacy call is distinguishable.
        if (typeof window !== 'undefined') {
          window.__mockLastMoveProjectId = projectId === undefined ? null : projectId;
          if (!window.__mockMoveProjectIds) window.__mockMoveProjectIds = [];
          window.__mockMoveProjectIds.push(projectId === undefined ? null : projectId);
        }

        // Test hook: simulate a main-process failure (e.g. dirty branch, spawn
        // error). Real main process reverts the DB move before throwing, so
        // the mock leaves the tasks array unchanged and throws.
        // Set window.__mockTaskMoveThrow = 'error message' before calling.
        if (typeof window !== 'undefined' && window.__mockTaskMoveThrow) {
          var throwMsg = window.__mockTaskMoveThrow;
          window.__mockTaskMoveThrow = null;
          throw new Error(throwMsg);
        }

        // Test hook: make tasks.move() return a controlled promise so the test
        // can observe behavior while the IPC is in flight (e.g. switch projects
        // before it resolves). Set window.__mockTaskMoveDeferred = true before
        // calling; the promise hangs until window.__mockTaskMoveResolve() runs.
        if (typeof window !== 'undefined' && window.__mockTaskMoveDeferred) {
          window.__mockTaskMoveDeferred = false;
          var resolveMoveRef;
          var pendingMove = new Promise(function (resolve) { resolveMoveRef = resolve; });
          window.__mockTaskMoveResolve = resolveMoveRef;
          await pendingMove;
        }

        var idx = tasks.findIndex(function (t) {
          return t.id === input.taskId;
        });
        if (idx < 0) return;

        var task = tasks[idx];
        var oldSwimlaneId = task.swimlane_id;
        var oldPosition = task.position;
        var newSwimlaneId = input.targetSwimlaneId;
        // No position is the end of the column, read before the shifts below, as
        // TaskRepository.move takes it.
        var newPosition = input.targetPosition !== undefined ? input.targetPosition : tasks.reduce(function (highest, columnTask) {
          return columnTask.swimlane_id === newSwimlaneId ? Math.max(highest, columnTask.position) : highest;
        }, -1) + 1;

        if (oldSwimlaneId === newSwimlaneId) {
          // Same-column reorder: shift positions between old and new
          var laneTasks = tasks.filter(function (t) {
            return t.swimlane_id === oldSwimlaneId;
          });
          // Remove from old position
          laneTasks.forEach(function (t) {
            if (t.id !== input.taskId && t.position > oldPosition) {
              t.position = t.position - 1;
            }
          });
          // Insert at new position
          laneTasks.forEach(function (t) {
            if (t.id !== input.taskId && t.position >= newPosition) {
              t.position = t.position + 1;
            }
          });
        } else {
          // Cross-column: close gap in source, make room in target
          tasks.forEach(function (t) {
            if (t.id !== input.taskId && t.swimlane_id === oldSwimlaneId && t.position > oldPosition) {
              t.position = t.position - 1;
            }
          });
          tasks.forEach(function (t) {
            if (t.swimlane_id === newSwimlaneId && t.position >= newPosition) {
              t.position = t.position + 1;
            }
          });
        }

        tasks[idx] = Object.assign({}, task, {
          swimlane_id: newSwimlaneId,
          position: newPosition,
          updated_at: now(),
        });

        // Mirror main-process behavior: a move between two columns that run an agent
        // puts the task's Artifacts view away (closeArtifactsView). The mock folds no
        // Board Profile over a column, so the columns' own settings decide.
        var runsAgent = function (laneId) {
          var lane = swimlanes.find(function (candidate) { return candidate.id === laneId; });
          return !!lane && lane.auto_spawn === true && lane.role !== 'todo' && lane.role !== 'done';
        };
        if (oldSwimlaneId !== newSwimlaneId && runsAgent(oldSwimlaneId) && runsAgent(newSwimlaneId)) {
          var savedView = tasks[idx].detail_view_state ? JSON.parse(tasks[idx].detail_view_state) : null;
          if (savedView && savedView.artifactsOpen) {
            delete savedView.artifactsOpen;
            tasks[idx].detail_view_state = JSON.stringify(savedView);
          }
          var closed = { projectId: projectId || currentProjectId, taskId: input.taskId, artifactId: null, version: null, closes: true };
          localArtifactListeners.slice().forEach(function (listener) { listener(closed); });
        }

        // Mirror main-process behavior: moving into a lane with role 'done'
        // archives the task. See src/main/ipc/handlers/task-move.ts L236.
        // NOTE: after a Done move, tasks.list() will NOT return this task and
        // tasks.listArchived() WILL. Tests that call loadBoard() after a Done
        // move should probe archivedTasks, not tasks.
        var targetLane = swimlanes.find(function (s) { return s.id === newSwimlaneId; });
        if (targetLane && targetLane.role === 'done') {
          var archived = Object.assign({}, tasks[idx], {
            archived_at: now(),
          });
          archivedTasks.push(archived);
          tasks.splice(idx, 1);
        }

        // Mirror main-process behavior: a cross-column move into a todo-role
        // lane tears the task's session down (cleanupTaskResources ->
        // SessionManager.remove()), and main announces each removal on
        // session:removed AFTER the renderer's own optimistic eviction has
        // run. Splice in place: `sessions` is the closure array
        // __mockPreConfigure hands out, so tests that hold a reference keep
        // seeing the same array. The push is guarded on the helper being
        // installed (it is, once App.tsx has subscribed).
        if (targetLane && targetLane.role === 'todo' && oldSwimlaneId !== newSwimlaneId) {
          var removedSessions = [];
          for (var sessionIndex = sessions.length - 1; sessionIndex >= 0; sessionIndex--) {
            if (sessions[sessionIndex].taskId === input.taskId) {
              removedSessions.unshift(sessions[sessionIndex]);
              sessions.splice(sessionIndex, 1);
            }
          }
          tasks[idx] = Object.assign({}, tasks[idx], { session_id: null });
          if (typeof window !== 'undefined' && window.__mockFireRemoved) {
            removedSessions.forEach(function (removedSession) {
              window.__mockFireRemoved(
                removedSession.id,
                Object.assign({}, removedSession),
                removedSession.projectId,
              );
            });
          }
        }

        // Test hook: the move COMMITS, then the call rejects. Main can do this:
        // the DB move is written, then a later step (spawning the destination
        // column's agent, a transition action) throws, and the IPC rejects with
        // the task already in its new column. Unlike __mockTaskMoveThrow, which
        // rejects BEFORE touching anything, this leaves the committed move in the
        // arrays, so a spec can prove the caller reloads the committed half
        // however the call settles. Set window.__mockMoveRejectAfterCommit to the
        // rejection message; it is consumed by the next move. Placed after every
        // commit step above (the Done archive and the To Do session teardown).
        if (typeof window !== 'undefined' && window.__mockMoveRejectAfterCommit) {
          var rejectAfterCommitMessage = window.__mockMoveRejectAfterCommit;
          window.__mockMoveRejectAfterCommit = null;
          throw new Error(rejectAfterCommitMessage);
        }
      },
      listArchived: async function () {
        return withAttachmentCounts(visibleArchivedTasks());
      },
      listArchivedPreview: async function (limit) {
        // Mirror the repo: newest-first by archived_at, then LIMIT. Sorting a
        // copy so seeds with more than `limit` archived tasks pick the correct
        // preview subset (the same rows the real SELECT ... ORDER BY DESC would).
        var boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
        var visible = visibleArchivedTasks();
        var sorted = visible.slice().sort(function (a, b) {
          return String(b.archived_at || '').localeCompare(String(a.archived_at || ''));
        });
        // The newest `limit` of each board, as the repo reads them.
        var heldByBoard = {};
        var olderCountByBoard = {};
        var preview = [];
        var older = [];
        sorted.forEach(function (task) {
          var lane = swimlanes.find(function (candidate) { return candidate.id === task.swimlane_id; });
          var boardId = lane ? mockBoardIdOfLane(lane, currentProjectId) : mockHomeBoardIdOf(currentProjectId);
          heldByBoard[boardId] = (heldByBoard[boardId] || 0) + 1;
          if (heldByBoard[boardId] <= boundedLimit) { preview.push(task); return; }
          older.push(task);
          olderCountByBoard[boardId] = (olderCountByBoard[boardId] || 0) + 1;
        });
        // The labels of the Done cards left out of the preview, counted per label.
        var olderLabelCounts = new Map();
        older.forEach(function (task) {
          (task.labels || []).forEach(function (label) {
            olderLabelCounts.set(label, (olderLabelCounts.get(label) || 0) + 1);
          });
        });
        return {
          totalCount: visible.length,
          tasks: withAttachmentCounts(preview),
          olderLabelCounts: Array.from(olderLabelCounts),
          olderCountByBoard: olderCountByBoard,
        };
      },
      onAutoMoved: function (callback) {
        // Tests fire this via
        // window.__mockFireTaskAutoMoved(taskId, targetSwimlaneId, taskTitle, projectId).
        if (!window.__mockTaskAutoMovedListeners) window.__mockTaskAutoMovedListeners = [];
        window.__mockTaskAutoMovedListeners.push(callback);
        if (!window.__mockFireTaskAutoMoved) {
          window.__mockFireTaskAutoMoved = function (taskId, targetSwimlaneId, taskTitle, projectId) {
            var listeners = (window.__mockTaskAutoMovedListeners || []).slice();
            listeners.forEach(function (listener) { listener(taskId, targetSwimlaneId, taskTitle, projectId); });
          };
        }
        // A REAL unsubscribe, matching the preload bridge: App.tsx pushes this
        // onto its cleanups array, and a noop would leave the unmounted
        // renderer's listener attached across an HMR re-subscribe.
        return function () {
          var listeners = window.__mockTaskAutoMovedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onSpawnBlocked: function (callback) {
        // Tests fire this via window.__mockFireTaskSpawnBlocked(taskId, title, message, projectId).
        if (!window.__mockTaskSpawnBlockedListeners) window.__mockTaskSpawnBlockedListeners = [];
        window.__mockTaskSpawnBlockedListeners.push(callback);
        if (!window.__mockFireTaskSpawnBlocked) {
          window.__mockFireTaskSpawnBlocked = function (taskId, taskTitle, message, projectId) {
            var listeners = (window.__mockTaskSpawnBlockedListeners || []).slice();
            listeners.forEach(function (listener) { listener(taskId, taskTitle, message, projectId); });
          };
        }
        // A REAL unsubscribe, matching the preload bridge. App.tsx pushes this
        // onto its cleanups array, so returning a noop would leave the unmounted
        // component's handler registered and fire a duplicate toast after any
        // remount, HMR update or project switch.
        return function () {
          var listeners = window.__mockTaskSpawnBlockedListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      onStopScriptFailed: function (callback) {
        // Tests fire this via window.__mockFireStopScriptFailed(event).
        if (!window.__mockStopScriptFailedListeners) window.__mockStopScriptFailedListeners = [];
        window.__mockStopScriptFailedListeners.push(callback);
        if (!window.__mockFireStopScriptFailed) {
          window.__mockFireStopScriptFailed = function (event) {
            var listeners = (window.__mockStopScriptFailedListeners || []).slice();
            listeners.forEach(function (listener) { listener(event); });
          };
        }
        // A REAL unsubscribe, for the same reason onSpawnBlocked returns one.
        return function () {
          var listeners = window.__mockStopScriptFailedListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      onSpawnWarning: function (callback) {
        // Tests fire this via window.__mockFireTaskSpawnWarning(taskId, message, projectId, kind).
        if (!window.__mockTaskSpawnWarningListeners) window.__mockTaskSpawnWarningListeners = [];
        window.__mockTaskSpawnWarningListeners.push(callback);
        if (!window.__mockFireTaskSpawnWarning) {
          window.__mockFireTaskSpawnWarning = function (taskId, message, projectId, kind) {
            var listeners = (window.__mockTaskSpawnWarningListeners || []).slice();
            listeners.forEach(function (listener) { listener(taskId, message, projectId, kind); });
          };
        }
        // A REAL unsubscribe, for the same reason onSpawnBlocked returns one.
        return function () {
          var listeners = window.__mockTaskSpawnWarningListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      onAutoCommandResult: function (callback) {
        // Tests fire this via window.__mockFireAutoCommandResult(notice), where
        // `notice` is an AutoCommandResultNotice.
        if (!window.__mockAutoCommandResultListeners) window.__mockAutoCommandResultListeners = [];
        window.__mockAutoCommandResultListeners.push(callback);
        if (!window.__mockFireAutoCommandResult) {
          window.__mockFireAutoCommandResult = function (notice) {
            var listeners = (window.__mockAutoCommandResultListeners || []).slice();
            listeners.forEach(function (listener) { listener(notice); });
          };
        }
        // A REAL unsubscribe, for the same reason onSpawnBlocked returns one.
        return function () {
          var listeners = window.__mockAutoCommandResultListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      onConversationExpired: function (callback) {
        // Tests fire this via window.__mockFireConversationExpired(notice), where
        // `notice` is a ConversationExpiredNotice. Like main, it queues the notice
        // (latest per task) BEFORE it signals, and takeConversationExpired below
        // drains the queue, so a notice for a project that is not current waits
        // for that project instead of being dropped.
        if (!window.__mockConversationExpiredListeners) window.__mockConversationExpiredListeners = [];
        window.__mockConversationExpiredListeners.push(callback);
        if (!window.__mockFireConversationExpired) {
          window.__mockFireConversationExpired = function (notice) {
            if (!window.__mockPendingConversationExpired) window.__mockPendingConversationExpired = {};
            var pending = window.__mockPendingConversationExpired[notice.projectId] || [];
            pending = pending.filter(function (queued) { return queued.taskId !== notice.taskId; });
            pending.push(notice);
            window.__mockPendingConversationExpired[notice.projectId] = pending;
            var listeners = (window.__mockConversationExpiredListeners || []).slice();
            listeners.forEach(function (listener) { listener(notice); });
          };
        }
        // A REAL unsubscribe, for the same reason onSpawnBlocked returns one.
        return function () {
          var listeners = window.__mockConversationExpiredListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      takeConversationExpired: async function (projectId) {
        // Drains what __mockFireConversationExpired queued, once, as main's
        // synchronous handler does.
        var queues = window.__mockPendingConversationExpired || {};
        var pending = queues[projectId] || [];
        delete queues[projectId];
        return pending;
      },
      onCreatedByAgent: function (callback) {
        // Tests can fire this via window.__mockFireTaskCreatedByAgent(taskId, title, column, projectId).
        if (!window.__mockTaskCreatedListeners) window.__mockTaskCreatedListeners = [];
        window.__mockTaskCreatedListeners.push(callback);
        if (!window.__mockFireTaskCreatedByAgent) {
          window.__mockFireTaskCreatedByAgent = function (taskId, taskTitle, columnName, projectId) {
            var listeners = (window.__mockTaskCreatedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](taskId, taskTitle, columnName, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockTaskCreatedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onUpdatedByAgent: function (callback) {
        // Tests can fire this via window.__mockFireTaskUpdatedByAgent(taskId, title, projectId).
        if (!window.__mockTaskUpdatedListeners) window.__mockTaskUpdatedListeners = [];
        window.__mockTaskUpdatedListeners.push(callback);
        if (!window.__mockFireTaskUpdatedByAgent) {
          window.__mockFireTaskUpdatedByAgent = function (taskId, taskTitle, projectId) {
            var listeners = (window.__mockTaskUpdatedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](taskId, taskTitle, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockTaskUpdatedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onDeletedByAgent: function (callback) {
        // Tests can fire this via window.__mockFireTaskDeletedByAgent(taskId, title, projectId).
        if (!window.__mockTaskDeletedListeners) window.__mockTaskDeletedListeners = [];
        window.__mockTaskDeletedListeners.push(callback);
        if (!window.__mockFireTaskDeletedByAgent) {
          window.__mockFireTaskDeletedByAgent = function (taskId, taskTitle, projectId) {
            var listeners = (window.__mockTaskDeletedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](taskId, taskTitle, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockTaskDeletedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onSessionResync: function (callback) {
        // Tests can fire this via window.__mockFireTaskSessionResync(projectId).
        if (!window.__mockTaskSessionResyncListeners) window.__mockTaskSessionResyncListeners = [];
        window.__mockTaskSessionResyncListeners.push(callback);
        if (!window.__mockFireTaskSessionResync) {
          window.__mockFireTaskSessionResync = function (projectId) {
            var listeners = (window.__mockTaskSessionResyncListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](projectId); }
          };
        }
        return function () {
          var listeners = window.__mockTaskSessionResyncListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onPrLinkChanged: function (callback) {
        // Tests can fire this via window.__mockFireTaskPrLinkChanged(projectId).
        if (!window.__mockTaskPrLinkChangedListeners) window.__mockTaskPrLinkChangedListeners = [];
        window.__mockTaskPrLinkChangedListeners.push(callback);
        if (!window.__mockFireTaskPrLinkChanged) {
          window.__mockFireTaskPrLinkChanged = function (projectId) {
            var listeners = (window.__mockTaskPrLinkChangedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](projectId); }
          };
        }
        return function () {
          var listeners = window.__mockTaskPrLinkChangedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onMovedByAutomation: function (callback) {
        // Tests can fire this via window.__mockFireTaskMovedByAutomation(projectId).
        if (!window.__mockTaskMovedByAutomationListeners) window.__mockTaskMovedByAutomationListeners = [];
        window.__mockTaskMovedByAutomationListeners.push(callback);
        if (!window.__mockFireTaskMovedByAutomation) {
          window.__mockFireTaskMovedByAutomation = function (projectId) {
            var listeners = (window.__mockTaskMovedByAutomationListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](projectId); }
          };
        }
        return function () {
          var listeners = window.__mockTaskMovedByAutomationListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onChangedInOtherWindow: function (callback) {
        // Tests can fire this via window.__mockFireTaskChangedInOtherWindow(projectId),
        // standing in for main's push after a write from the detached Agent Monitor.
        if (!window.__mockTaskChangedInOtherWindowListeners) window.__mockTaskChangedInOtherWindowListeners = [];
        window.__mockTaskChangedInOtherWindowListeners.push(callback);
        if (!window.__mockFireTaskChangedInOtherWindow) {
          window.__mockFireTaskChangedInOtherWindow = function (projectId) {
            var listeners = (window.__mockTaskChangedInOtherWindowListeners || []).slice();
            for (var listenerIndex = 0; listenerIndex < listeners.length; listenerIndex++) {
              listeners[listenerIndex](projectId);
            }
          };
        }
        return function () {
          var listeners = window.__mockTaskChangedInOtherWindowListeners || [];
          var listenerIndex = listeners.indexOf(callback);
          if (listenerIndex >= 0) listeners.splice(listenerIndex, 1);
        };
      },
      onWorkflowCompleted: function (callback) {
        // Tests can fire this via window.__mockFireWorkflowCompleted({ workflowId, title, taskCount, projectId }).
        if (!window.__mockWorkflowCompletedListeners) window.__mockWorkflowCompletedListeners = [];
        window.__mockWorkflowCompletedListeners.push(callback);
        if (!window.__mockFireWorkflowCompleted) {
          window.__mockFireWorkflowCompleted = function (completed) {
            var listeners = (window.__mockWorkflowCompletedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](completed); }
          };
        }
        return function () {
          var listeners = window.__mockWorkflowCompletedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onWorkflowStalled: function (callback) {
        // Tests can fire this via window.__mockFireWorkflowStalled({ workflowId, projectId, taskId, taskTitle, reason }).
        if (!window.__mockWorkflowStalledListeners) window.__mockWorkflowStalledListeners = [];
        window.__mockWorkflowStalledListeners.push(callback);
        if (!window.__mockFireWorkflowStalled) {
          window.__mockFireWorkflowStalled = function (stalled) {
            var listeners = (window.__mockWorkflowStalledListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](stalled); }
          };
        }
        return function () {
          var listeners = window.__mockWorkflowStalledListeners || [];
          var listenerIndex = listeners.indexOf(callback);
          if (listenerIndex >= 0) listeners.splice(listenerIndex, 1);
        };
      },
      onWorkflowReopenNotice: function (callback) {
        // Tests can fire this via window.__mockFireWorkflowReopenNotice({ projectId, workflowId, kind, taskDisplayIds }).
        if (!window.__mockWorkflowReopenNoticeListeners) window.__mockWorkflowReopenNoticeListeners = [];
        window.__mockWorkflowReopenNoticeListeners.push(callback);
        if (!window.__mockFireWorkflowReopenNotice) {
          window.__mockFireWorkflowReopenNotice = function (notice) {
            var listeners = (window.__mockWorkflowReopenNoticeListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](notice); }
          };
        }
        return function () {
          var listeners = window.__mockWorkflowReopenNoticeListeners || [];
          var listenerIndex = listeners.indexOf(callback);
          if (listenerIndex >= 0) listeners.splice(listenerIndex, 1);
        };
      },
      onMovedByMobile: function (callback) {
        // Tests can fire this via window.__mockFireTaskMovedByMobile(projectId).
        if (!window.__mockTaskMovedByMobileListeners) window.__mockTaskMovedByMobileListeners = [];
        window.__mockTaskMovedByMobileListeners.push(callback);
        if (!window.__mockFireTaskMovedByMobile) {
          window.__mockFireTaskMovedByMobile = function (projectId) {
            var listeners = (window.__mockTaskMovedByMobileListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](projectId); }
          };
        }
        // A REAL unsubscribe, matching the preload bridge - never a noop.
        return function () {
          var listeners = window.__mockTaskMovedByMobileListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onSpawnProgress: function (callback) {
        // Tests can fire this via window.__mockFireSpawnProgress(taskId, label).
        if (!window.__mockSpawnProgressListeners) window.__mockSpawnProgressListeners = [];
        window.__mockSpawnProgressListeners.push(callback);
        if (!window.__mockFireSpawnProgress) {
          window.__mockFireSpawnProgress = function (taskId, label) {
            var listeners = (window.__mockSpawnProgressListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](taskId, label); }
          };
        }
        return function () {
          var listeners = window.__mockSpawnProgressListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      getSpawnProgress: async function () {
        return {};
      },
      onBulkDeleteProgress: function (callback) {
        bulkDeleteProgressCallbacks.push(callback);
        return function () {
          var idx = bulkDeleteProgressCallbacks.indexOf(callback);
          if (idx >= 0) bulkDeleteProgressCallbacks.splice(idx, 1);
        };
      },
      unarchive: async function (input) {
        // Test hook: record every call (task id), mirroring tasks.move's
        // __mockMoveProjectIds counter, so a test can assert this path was
        // never reached (e.g. a gate that should keep a hotkey off an
        // archived task's window).
        if (typeof window !== 'undefined') {
          if (!window.__mockUnarchiveCallIds) window.__mockUnarchiveCallIds = [];
          window.__mockUnarchiveCallIds.push(input.id);
        }

        // Test hook: simulate a main-process failure (e.g. worktree conflict).
        // Real main process leaves archivedTasks unchanged before throwing, so
        // the mock also leaves them unchanged and throws. The renderer's catch
        // block restores the optimistic snapshot, which mirrors real behaviour.
        // Set window.__mockTaskUnarchiveThrow = 'error message' before calling.
        if (typeof window !== 'undefined' && window.__mockTaskUnarchiveThrow) {
          var throwMsg = window.__mockTaskUnarchiveThrow;
          window.__mockTaskUnarchiveThrow = null;
          throw new Error(throwMsg);
        }

        // Test hook: make tasks.unarchive() return a controlled promise so the
        // test can observe the intermediate optimistic state before the IPC
        // resolves. Set window.__mockTaskUnarchiveDeferred = true before calling;
        // the promise hangs until window.__mockTaskUnarchiveResolve() is called.
        if (typeof window !== 'undefined' && window.__mockTaskUnarchiveDeferred) {
          window.__mockTaskUnarchiveDeferred = false;
          var resolveRef;
          var pending = new Promise(function (res) { resolveRef = res; });
          window.__mockTaskUnarchiveResolve = resolveRef;
          await pending;
        }

        var idx = archivedTasks.findIndex(function (t) {
          return t.id === input.id;
        });
        if (idx < 0) throw new Error('Archived task not found: ' + input.id);
        // Mirrors TASK_UNARCHIVE and restoredLaneOrder (src/shared/board/restore-lane-order.ts):
        // a whole-number index inside the lane, the end slot included, places
        // the restored task there and writes the lane's order back as dense
        // positions. Without one the mock keeps its long-standing position 0,
        // which existing specs and the web demo rely on. Main puts it last there.
        var restorePosition = 0;
        var laneTaskIds = tasks
          .filter(function (laneTask) { return laneTask.swimlane_id === input.targetSwimlaneId && laneTask.id !== input.id; })
          .sort(function (firstTask, secondTask) { return firstTask.position - secondTask.position; })
          .map(function (laneTask) { return laneTask.id; });
        if (typeof input.position === 'number' && Number.isInteger(input.position)
          && input.position >= 0 && input.position <= laneTaskIds.length) {
          restorePosition = input.position;
          laneTaskIds.splice(restorePosition, 0, input.id);
          tasks.forEach(function (laneTask, taskIndex) {
            var densePosition = laneTaskIds.indexOf(laneTask.id);
            if (densePosition >= 0 && laneTask.position !== densePosition) {
              tasks[taskIndex] = Object.assign({}, laneTask, { position: densePosition });
            }
          });
        }
        var task = Object.assign({}, archivedTasks[idx], {
          swimlane_id: input.targetSwimlaneId,
          archived_at: null,
          position: restorePosition,
          updated_at: now(),
        });
        archivedTasks.splice(idx, 1);
        tasks.push(task);
        return task;
      },
      // Test hook: expose the live count of registered progress listeners so
      // specs can verify that the renderer's `finally { unsubscribe() }` block
      // actually runs and drops its subscriber after the operation settles.
      __getBulkDeleteCallbackCount: function () {
        return bulkDeleteProgressCallbacks.length;
      },
      bulkDelete: async function (ids) {
        // Test hook: simulate a hard IPC throw (e.g. no project open).
        // Set window.__mockBulkDeleteThrow = 'error message' before calling.
        if (typeof window !== 'undefined' && window.__mockBulkDeleteThrow) {
          var throwMsg = window.__mockBulkDeleteThrow;
          window.__mockBulkDeleteThrow = null;
          throw new Error(throwMsg);
        }

        // Test hook: simulate partial worktree-cleanup failures.
        // Set window.__mockBulkDeleteFailureIds = ['id1', 'id2'] before calling.
        // Those IDs will be included in failures[] but still removed from the DB.
        var forcedFailureIds = (typeof window !== 'undefined' && window.__mockBulkDeleteFailureIds) || [];
        if (typeof window !== 'undefined') window.__mockBulkDeleteFailureIds = null;

        var failures = [];
        var total = ids.length;
        function emit(completed) {
          var payload = { completed: completed, total: total, failures: failures.slice() };
          for (var j = 0; j < bulkDeleteProgressCallbacks.length; j++) {
            try { bulkDeleteProgressCallbacks[j](payload); } catch (_) { /* noop */ }
          }
        }
        emit(0);
        for (var i = 0; i < ids.length; i++) {
          var taskId = ids[i];
          var idx = archivedTasks.findIndex(function (t) { return t.id === taskId; });
          if (idx >= 0) archivedTasks.splice(idx, 1);
          var tIdx = tasks.findIndex(function (t) { return t.id === taskId; });
          if (tIdx >= 0) tasks.splice(tIdx, 1);
          // Inject worktree-cleanup failure for forced IDs
          if (forcedFailureIds.indexOf(taskId) !== -1) {
            failures.push({ id: taskId, error: 'Worktree directory could not be removed: /mock/worktrees/' + taskId.slice(0, 8) });
          }
          emit(i + 1);
        }
        return { deleted: total - failures.length, failures: failures };
      },
      switchBranch: async function (input) {
        var idx = tasks.findIndex(function (t) { return t.id === input.taskId; });
        if (idx < 0) throw new Error('Task not found: ' + input.taskId);
        var task = tasks[idx];
        var updates = { base_branch: input.newBaseBranch || null, updated_at: now() };
        if (input.enableWorktree && !task.worktree_path) {
          updates.worktree_path = '/mock/worktrees/' + task.id.slice(0, 8);
          updates.branch_name = task.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) + '-' + task.id.slice(0, 8);
          // Mirrors TaskRepository.recordWorktree: a task that gains a worktree
          // stops claiming it runs in the shared checkout.
          updates.worktree_skip_reason = null;
          updates.use_worktree = 1;
        }
        tasks[idx] = Object.assign({}, task, updates);
        return withAttachmentCount(tasks[idx]);
      },
      updateFromBase: async function (input) {
        var exists = tasks.some(function (t) { return t.id === input.taskId; });
        if (!exists) throw new Error('Task not found: ' + input.taskId);
        // Tests steer the outcome by setting window.__mockUpdateFromBaseResult
        // to any TaskUpdateFromBaseResult shape.
        return window.__mockUpdateFromBaseResult || { status: 'already-up-to-date', baseBranch: 'main' };
      },
      bulkUnarchive: async function (ids, targetSwimlaneId) {
        for (var i = 0; i < ids.length; i++) {
          var idx = archivedTasks.findIndex(function (t) { return t.id === ids[i]; });
          if (idx >= 0) {
            var task = Object.assign({}, archivedTasks[idx], {
              swimlane_id: targetSwimlaneId,
              archived_at: null,
              position: 0,
              updated_at: now(),
            });
            archivedTasks.splice(idx, 1);
            tasks.push(task);
          }
        }
      },
      setRuntimeOverride: async function (input) {
        // Test hook: spec can override the response (e.g. to assert error
        // handling) by setting window.__mockSetRuntimeOverrideResult before
        // calling. Defaults to a successful 'restart' when the task has a
        // session_id (the real handler restarts a task session on any model or
        // effort change, it never types a slash), otherwise 'persisted'.
        if (typeof window !== 'undefined') {
          if (!window.__mockSetRuntimeOverrideCalls) window.__mockSetRuntimeOverrideCalls = [];
          window.__mockSetRuntimeOverrideCalls.push(input);
        }
        if (typeof window !== 'undefined' && typeof window.__mockSetRuntimeOverrideResult === 'function') {
          return window.__mockSetRuntimeOverrideResult(input);
        }
        var idx = tasks.findIndex(function (t) { return t.id === input.taskId; });
        if (idx < 0) return { ok: false, reason: 'task not found' };
        var patch = {};
        if (input.model !== undefined) patch.model_override = input.model;
        if (input.effort !== undefined) patch.effort_override = input.effort;
        tasks[idx] = Object.assign({}, tasks[idx], patch, { updated_at: now() });
        var mode = tasks[idx].session_id ? 'restart' : 'persisted';
        return { ok: true, mode: mode };
      },
      // The Changes panel's Pull request section. Specs and the web demo seed
      // `window.__mockPrChecks[taskId]` with a PRChecks object; an unseeded task
      // has no checks (null), like a PR whose host lists none. A seed of
      // { checks: [], checksPageUrl: null, signInRequired: { host } } is a server with no sign-in.
      listPrChecks: async function (taskId, projectId) {
        if (typeof window !== 'undefined') {
          window.__mockListPrChecksCalls = window.__mockListPrChecksCalls || [];
          window.__mockListPrChecksCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
          var seeded = window.__mockPrChecks && window.__mockPrChecks[taskId];
          if (seeded) return JSON.parse(JSON.stringify(seeded));
        }
        return null;
      },
      // "Send to agent". `window.__mockSendPrChecksResult` (an object, or a
      // function of (taskId, projectId) that may throw) overrides; the default
      // counts the seeded failed checks and reports them sent to a running agent.
      sendPrChecks: async function (taskId, projectId) {
        if (typeof window !== 'undefined') {
          window.__mockSendPrChecksCalls = window.__mockSendPrChecksCalls || [];
          window.__mockSendPrChecksCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
          var override = window.__mockSendPrChecksResult;
          if (typeof override === 'function') return override(taskId, projectId);
          if (override) return override;
          var seededChecks = window.__mockPrChecks && window.__mockPrChecks[taskId];
          var failed = seededChecks ? seededChecks.checks.filter(function (check) { return check.status === 'failed'; }).length : 0;
          return { outcome: 'sent', count: failed };
        }
        return { outcome: 'sent', count: 0 };
      },
      // A comment on picked Changes lines. Calls are recorded in
      // window.__mockChangesCommentCalls as { taskId, input, projectId };
      // window.__mockChangesCommentResult (an object, or a function that may
      // throw) overrides the default, which reports it sent to a running agent.
      sendChangesComment: async function (taskId, input, projectId) {
        window.__mockChangesCommentCalls = window.__mockChangesCommentCalls || [];
        window.__mockChangesCommentCalls.push({ taskId: taskId, input: input, projectId: projectId === undefined ? null : projectId });
        var commentOverride = window.__mockChangesCommentResult;
        if (typeof commentOverride === 'function') return commentOverride(taskId, input, projectId);
        if (commentOverride) return commentOverride;
        return { outcome: 'sent' };
      },
      // A saved prompt sent from a task's header or menu. Calls are recorded in
      // window.__mockSendBoardPromptCalls as { taskId, promptId, projectId };
      // window.__mockSendBoardPromptResult (an object, or a function that may
      // throw) overrides the default, which is 'sent' while the task has a
      // running session and 'held' otherwise, as main answers.
      sendBoardPrompt: async function (taskId, promptId, projectId) {
        window.__mockSendBoardPromptCalls = window.__mockSendBoardPromptCalls || [];
        window.__mockSendBoardPromptCalls.push({ taskId: taskId, promptId: promptId, projectId: projectId === undefined ? null : projectId });
        var promptOverride = window.__mockSendBoardPromptResult;
        if (typeof promptOverride === 'function') return promptOverride(taskId, promptId, projectId);
        if (promptOverride) return promptOverride;
        var running = sessions.some(function (session) { return session.taskId === taskId && session.status === 'running'; });
        return { outcome: running ? 'sent' : 'held' };
      },
      // The Issues field's lookup. Real resolution parses six trackers and asks
      // each one for its title; the mock knows GitHub only: an issue URL, a
      // pull request URL (refused when it is the task's own pr_url, linked
      // otherwise), or #n against window.__mockIssueRemote ('owner/repo',
      // default 'acme/web'). window.__mockResolveIssueLinkResult (an object, or
      // a function of (text, projectId, taskId)) overrides the answer, and every
      // call is kept in window.__mockResolveIssueLinkCalls.
      resolveIssueLink: async function (text, projectId, taskId) {
        window.__mockResolveIssueLinkCalls = window.__mockResolveIssueLinkCalls || [];
        window.__mockResolveIssueLinkCalls.push({
          text: text,
          projectId: projectId === undefined ? null : projectId,
          taskId: taskId === undefined ? null : taskId,
        });
        var issueOverride = window.__mockResolveIssueLinkResult;
        if (typeof issueOverride === 'function') return issueOverride(text, projectId, taskId);
        if (issueOverride) return issueOverride;
        var trimmed = String(text || '').trim();
        if (!trimmed) return { ok: false, refusal: 'empty', message: 'Paste an issue link or #number.' };
        var repository = null;
        var number = null;
        var kind = 'issues';
        // A Bitbucket Cloud pull request, read as main's parser reads it:
        // lower case workspace and repository, any page below the PR. It returns
        // here rather than in the GitHub tail below, whose own-PR check and link
        // build know only github.com's `/pull/` shape.
        var bitbucketMatch = /^https?:\/\/(?:www\.)?bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)(?:[/?#]|$)/i.exec(trimmed);
        if (bitbucketMatch) {
          var bitbucketRepository = (bitbucketMatch[1] + '/' + bitbucketMatch[2]).toLowerCase();
          var bitbucketUrl = 'https://bitbucket.org/' + bitbucketRepository + '/pull-requests/' + bitbucketMatch[3];
          if (taskId) {
            var bitbucketOwner = tasks.find(function (candidate) { return candidate.id === taskId; });
            var bitbucketOwnMatch = bitbucketOwner && bitbucketOwner.pr_url
              ? /^https?:\/\/(?:www\.)?bitbucket\.org\/([^/]+\/[^/]+\/pull-requests\/\d+)/i.exec(String(bitbucketOwner.pr_url))
              : null;
            if (bitbucketOwnMatch && 'https://bitbucket.org/' + bitbucketOwnMatch[1].toLowerCase() === bitbucketUrl) {
              return { ok: false, refusal: 'own-pull-request', message: 'That is this task\'s own pull request. It is on the card already; kangentic_link_pr refreshes it.' };
            }
          }
          return {
            ok: true,
            link: {
              url: bitbucketUrl,
              tracker: 'bitbucket',
              issue_id: bitbucketMatch[3],
              display_id: '#' + bitbucketMatch[3],
              repository: bitbucketRepository,
              title: null,
            },
          };
        }
        var short = /^#(\d{1,9})$/.exec(trimmed);
        if (short) {
          repository = window.__mockIssueRemote || 'acme/web';
          number = short[1];
        } else {
          var full = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)/i.exec(trimmed);
          if (full) {
            repository = full[1] + '/' + full[2];
            number = full[4];
            kind = full[3].toLowerCase();
          }
        }
        if (!repository || !number) {
          return { ok: false, refusal: 'not-an-issue', message: 'That is not an issue link.' };
        }
        // The mock parses GitHub and Bitbucket Cloud only. Like main's isSamePullRequest, a suffix
        // after the number (`/files`, `#comment`) still names the same PR.
        if (kind === 'pull' && taskId) {
          var owner = tasks.find(function (candidate) { return candidate.id === taskId; });
          var ownMatch = owner && owner.pr_url ? /^(.*?\/pull\/\d+)/i.exec(String(owner.pr_url)) : null;
          var ownUrl = ownMatch ? ownMatch[1].toLowerCase() : null;
          if (ownUrl && ownUrl === ('https://github.com/' + repository + '/pull/' + number).toLowerCase()) {
            return { ok: false, refusal: 'own-pull-request', message: 'That is this task\'s own pull request. It is on the card already; kangentic_link_pr refreshes it.' };
          }
        }
        return {
          ok: true,
          link: {
            url: 'https://github.com/' + repository + '/' + kind + '/' + number,
            tracker: 'github',
            issue_id: number,
            display_id: '#' + number,
            repository: repository,
            title: null,
          },
        };
      },
      resolvePr: async function (taskId, projectId) {
        // Test hook: spec can override the response by setting
        // window.__mockResolvePrResult before calling. Defaults to returning the
        // task unchanged (no PR linked) - real resolution needs the gh CLI.
        // Takes the projectId the preload forwards, like the real handler.
        if (typeof window !== 'undefined') {
          if (!window.__mockResolvePrCalls) window.__mockResolvePrCalls = [];
          window.__mockResolvePrCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
          if (typeof window.__mockResolvePrResult === 'function') {
            return window.__mockResolvePrResult(taskId);
          }
        }
        var found = tasks.find(function (t) { return t.id === taskId; }) || null;
        // Mirror the real anchor gate: a task with nothing to search by is
        // `no-anchor`, never `not-found`.
        var hasAnchor = !!(found && (
          found.pr_number != null || found.worktree_path || found.branch_name || found.head_sha || found.pushed_branch
        ));
        if (found && !hasAnchor) return { task: found, linked: false, reason: 'no-anchor' };
        var isLinked = !!(found && found.pr_url);
        return { task: found, linked: isLinked, reason: isLinked ? 'unchanged' : 'not-found' };
      },
      setDetailViewState: async function (taskId, state, projectId) {
        // Persist the detail-view-state blob onto the mock task row (serialized
        // like the real repo) so a spec can assert hydration + debounced saves.
        // Records calls + the stamped projectId for project-scoped assertions.
        if (typeof window !== 'undefined') {
          if (!window.__mockDetailViewStateCalls) window.__mockDetailViewStateCalls = [];
          window.__mockDetailViewStateCalls.push({
            taskId: taskId,
            state: state,
            projectId: projectId === undefined ? null : projectId,
          });
        }
        var found = tasks.find(function (t) { return t.id === taskId; });
        if (found) found.detail_view_state = state ? JSON.stringify(state) : null;
      },
    },

    localArtifacts: {
      // projectId is taken for parity with the preload: the mock holds one project's artifacts.
      list: async function (taskId, _projectId) {
        if (typeof window !== 'undefined') window.__mockLocalArtifactListCalls = (window.__mockLocalArtifactListCalls || 0) + 1;
        return JSON.parse(JSON.stringify(localArtifactsOf(taskId)));
      },
      // No loopback server in a browser. The web demo's build serves the viewer page and a
      // recorded artifact's files itself, and names them in window.__mockArtifactViewers
      // ({ artifactId: { page, token } }, page relative to this document); any other artifact's
      // frame shows nothing.
      urls: async function (_taskId, artifactId, _projectId) {
        var viewers = typeof window !== 'undefined' ? window.__mockArtifactViewers : null;
        var served = viewers && typeof viewers === 'object' ? viewers[artifactId] : null;
        if (!served || typeof served.page !== 'string' || typeof served.token !== 'string') return { viewerUrl: 'about:blank' };
        var url = new URL(served.page, window.location.href);
        url.searchParams.set('a', served.token);
        return { viewerUrl: url.href };
      },
      deleteVersion: async function (taskId, artifactId, version, projectId) {
        keepLocalArtifactVersions(projectId, taskId, artifactId, version, function (entry) { return entry.number !== version; });
      },
      deletePreviousVersions: async function (taskId, artifactId, version, projectId) {
        keepLocalArtifactVersions(projectId, taskId, artifactId, version, function (entry) { return entry.number >= version; });
      },
      newCanvas: async function (taskId, projectId) {
        var now = new Date().toISOString();
        var artifact = {
          id: 'mock-artifact-' + Math.random().toString(36).slice(2, 10),
          taskId: taskId,
          name: 'Untitled canvas',
          kind: 'canvas',
          original: null,
          versions: [{ number: 1, savedAt: now, bytes: 400 }],
          nextVersion: 2,
          createdAt: now,
          updatedAt: now,
        };
        localArtifactsOf(taskId).push(artifact);
        announceLocalArtifactChange(projectId, taskId, artifact.id);
        return JSON.parse(JSON.stringify(artifact));
      },
      // A card's picture. A test sets window.__mockArtifactStills = { artifactId: dataUrl }, or
      // 'artifactId:version' for one version's; with none a card keeps its icon.
      still: async function (_taskId, artifactId, _projectId, version) {
        var stills = typeof window !== 'undefined' ? window.__mockArtifactStills : null;
        return (stills && (stills[artifactId + ':' + version] || stills[artifactId])) || null;
      },
      // No page is drawn in a browser: a copy is recorded for a spec to read, and lands unless a
      // spec set `__mockArtifactCopyFails`.
      copyPicture: async function (taskId, artifactId, _projectId, version, board, crop) {
        if (!window.__mockArtifactCopies) window.__mockArtifactCopies = [];
        var copy = { taskId: taskId, artifactId: artifactId, version: version, board: board };
        if (crop) copy.crop = crop;
        window.__mockArtifactCopies.push(copy);
        return !window.__mockArtifactCopyFails;
      },
      // No agent runs in a browser, so a send is held for the next one, as main does with none running.
      // Each send is logged on window.__mockArtifactSends, so a spec reads what main would get.
      // window.__mockArtifactSendResult answers in place of that, as main does with an agent running.
      send: async function (taskId, input, _projectId) {
        if (!window.__mockArtifactSends) window.__mockArtifactSends = [];
        window.__mockArtifactSends.push({ taskId: taskId, input: JSON.parse(JSON.stringify(input)) });
        // window.__mockArtifactSendGate, a promise, holds the send the way an agent still starting does. One that rejects fails it.
        if (window.__mockArtifactSendGate) await window.__mockArtifactSendGate;
        return window.__mockArtifactSendResult || { outcome: 'held', sessionId: null };
      },
      // Nothing starts in a browser. Each call is logged, so a spec reads when the view asks.
      warmAgent: async function (taskId, _projectId) {
        if (!window.__mockArtifactWarms) window.__mockArtifactWarms = [];
        window.__mockArtifactWarms.push(taskId);
      },
      // No agent publishes in a browser: a Publish stays running until a spec ends it with
      // __mockEndArtifactPublish({ artifactId, outcome, url?, failure? }), which writes the link and
      // pushes the end as main does. Each request is logged on window.__mockArtifactPublishes, and
      // window.__mockArtifactPublishRefusal, a string, refuses the next one with that reason.
      publish: async function (taskId, artifactId, version, projectId) {
        if (window.__mockArtifactPublishRefusal) {
          var refusal = window.__mockArtifactPublishRefusal;
          window.__mockArtifactPublishRefusal = null;
          throw new Error(refusal);
        }
        if (!window.__mockArtifactPublishes) window.__mockArtifactPublishes = [];
        window.__mockArtifactPublishes.push({ taskId: taskId, artifactId: artifactId, version: version });
        artifactPublishesRunning.push({ projectId: projectId, taskId: taskId, artifactId: artifactId, version: version });
        window.__mockEndArtifactPublish = function (end) {
          var index = artifactPublishesRunning.findIndex(function (running) { return running.artifactId === end.artifactId; });
          if (index < 0) return;
          var running = artifactPublishesRunning.splice(index, 1)[0];
          var ended = localArtifactsOf(running.taskId).find(function (entry) { return entry.id === running.artifactId; });
          var endedTask = tasks.find(function (task) { return task.id === running.taskId; });
          var event = { projectId: running.projectId, taskId: running.taskId, artifactId: running.artifactId, version: running.version, artifactName: ended ? ended.name : '', taskTitle: endedTask ? endedTask.title : null, buttonShown: artifactPublishButtonsShown.indexOf(running.projectId + ':' + running.taskId + ':' + running.artifactId + ':' + running.version) >= 0, outcome: end.outcome };
          if (end.outcome === 'published') {
            var found = localArtifactsOf(running.taskId).find(function (entry) { return entry.id === running.artifactId; });
            if (found) found.published = { url: end.url, version: running.version, accountId: end.accountId, publishedAt: new Date().toISOString() };
            event.url = end.url;
            announceLocalArtifactChange(running.projectId, running.taskId, running.artifactId);
          } else {
            event.failure = end.failure || 'no-link';
          }
          artifactPublishEndedListeners.forEach(function (listener) { listener(event); });
        };
      },
      // The one window here reports its Publish buttons as main's set, so an end reads buttonShown from it.
      showPublishButtons: async function (keys) {
        artifactPublishButtonsShown = keys.slice();
      },
      publishing: async function (taskId, projectId) {
        return artifactPublishesRunning
          .filter(function (running) { return running.taskId === taskId && running.projectId === projectId; })
          .map(function (running) { return { artifactId: running.artifactId, version: running.version }; });
      },
      onPublishEnded: function (callback) {
        artifactPublishEndedListeners.push(callback);
        return function () {
          artifactPublishEndedListeners = artifactPublishEndedListeners.filter(function (listener) { return listener !== callback; });
        };
      },
      onBuildEnded: function (callback) {
        artifactBuildEndedListeners.push(callback);
        return function () {
          artifactBuildEndedListeners = artifactBuildEndedListeners.filter(function (listener) { return listener !== callback; });
        };
      },
      importFile: async function (taskId, input, projectId) {
        var fileName = input && typeof input.fileName === 'string' ? input.fileName : 'file';
        var lower = fileName.toLowerCase();
        // As main does (file-originals.ts): no file is refused, and a type nothing draws is a card.
        var kind = /\.(html?)$/.test(lower) ? 'web'
          : /\.pdf$/.test(lower) ? 'pdf'
          : /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico|jxl)$/.test(lower) ? 'image'
          : /\.(mp4|m4v|webm|mov|ogv)$/.test(lower) ? 'video'
          : /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus)$/.test(lower) ? 'audio'
          : /\.(md|markdown|txt|csv|tsv|json|ya?ml|log|ipynb)$/.test(lower) ? 'text'
          : /\.(docx|docm|dotx|xlsx|xlsm|xltx|pptx|pptm|potx)$/.test(lower) ? 'document'
          : 'file';
        var original = { kind: kind, file: kind === 'web' ? 'index.html' : fileName };
        if (kind === 'document') original.readable = 'readable.md';
        // window.__mockArtifactImportToHost = { totalBytes } plays a copy to a remote
        // project's host: one progress push at a quarter, then it waits. Cancel rejects
        // it as main does; __mockFinishArtifactImport() lets it land.
        var toHost = typeof window !== 'undefined' ? window.__mockArtifactImportToHost : null;
        if (toHost && input.importId) {
          var importId = input.importId;
          var totalBytes = toHost.totalBytes;
          await new Promise(function (resolve, reject) {
            artifactImportsInFlight[importId] = { resolve: resolve, reject: reject };
            window.__mockFinishArtifactImport = function () { resolve(); };
            setTimeout(function () {
              artifactImportProgressListeners.forEach(function (listener) { listener({ importId: importId, sentBytes: Math.floor(totalBytes / 4), totalBytes: totalBytes }); });
            }, 0);
          }).finally(function () { delete artifactImportsInFlight[importId]; });
        }
        return addMockOriginal(projectId, taskId, fileName.replace(/\.[^.]+$/, ''), original);
      },
      cancelImport: async function (importId, _projectId) {
        var running = artifactImportsInFlight[importId];
        if (running) running.reject(new Error('Bringing the file in was canceled.'));
      },
      onImportProgress: function (callback) {
        artifactImportProgressListeners.push(callback);
        return function () {
          artifactImportProgressListeners = artifactImportProgressListeners.filter(function (listener) { return listener !== callback; });
        };
      },
      // No page loads in a browser, so a link copies at once unless a spec says otherwise in
      // window.__mockLinkCopies[href]: { gate: a promise that holds it, failure: a string it fails
      // with, unopened: true for a page this person can't open }. It is read once the gate opens.
      // Each ask is logged on window.__mockSnapshotOriginalCalls.
      snapshotOriginal: async function (taskId, url, projectId) {
        var parsed;
        try { parsed = new URL(url); } catch (_error) { throw new Error('That is not a web address.'); }
        if (typeof window !== 'undefined') {
          if (!window.__mockSnapshotOriginalCalls) window.__mockSnapshotOriginalCalls = [];
          window.__mockSnapshotOriginalCalls.push({ taskId: taskId, url: parsed.href, projectId: projectId });
          var planOf = function () { return (window.__mockLinkCopies || {})[parsed.href] || {}; };
          if (planOf().gate) await planOf().gate;
          if (planOf().failure) throw new Error(planOf().failure);
          if (planOf().unopened) return { outcome: 'unopened' };
        }
        var host = parsed.hostname.replace(/^www\./, '');
        var kind = /(^|\.)figma\.com$/.test(host) ? 'figma' : /(^|\.)claude\.ai$/.test(host) ? 'claude' : 'web';
        // As main does: one copy per task and link, the newest when there are several.
        var existing = localArtifactsOf(taskId)
          .filter(function (entry) { return entry.original && entry.original.url && mockLinkKey(entry.original.url) === parsed.href; })
          .sort(function (left, right) { return String(right.createdAt || '').localeCompare(String(left.createdAt || '')); })[0];
        // A page saved in place of the link's own, by an older build, is filled in where it is.
        if (existing && existing.original.standIn && existing.versions.length === 0) {
          existing.original = { kind: kind, url: parsed.href, file: 'index.html', bytes: 10, savedAt: new Date().toISOString() };
          existing.updatedAt = new Date().toISOString();
          announceLocalArtifactChange(projectId, taskId, existing.id);
        }
        if (existing) return { outcome: 'saved', artifact: JSON.parse(JSON.stringify(existing)) };
        return { outcome: 'saved', artifact: addMockOriginal(projectId, taskId, mockLinkNameOnTask(taskId, parsed.href) || host, { kind: kind, url: parsed.href, file: 'index.html' }) };
      },
      // No page loads in a browser, so a retake writes nothing; the calls are kept for a spec to read.
      retakeOriginal: async function (taskId, artifactId, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockRetakeOriginalCalls) window.__mockRetakeOriginalCalls = [];
          window.__mockRetakeOriginalCalls.push({ taskId: taskId, artifactId: artifactId, projectId: projectId });
        }
        var found = localArtifactsOf(taskId).find(function (entry) { return entry.id === artifactId; });
        if (!found) throw new Error('That artifact is gone.');
        // As main does: a link with no version yet is copied again and announced, and a copy nobody
        // named takes the link's name on the task. No page loads here, so there is no page title.
        if (found.original && found.original.url && found.versions.length === 0) {
          found.original = Object.assign({}, found.original, { savedAt: new Date().toISOString() });
          var linkName = found.nameChosen ? null : mockLinkNameOnTask(taskId, found.original.url);
          if (linkName !== null) found.name = linkName;
          announceLocalArtifactChange(projectId, taskId, artifactId);
        }
        return JSON.parse(JSON.stringify(found));
      },
      // A live link board's webview. A test reads the ids it marked and sends
      // an Escape typed into one with __mockLiveLinkEscape(id).
      markLiveLinkGuest: async function (webContentsId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockLiveLinkGuests) window.__mockLiveLinkGuests = [];
          window.__mockLiveLinkGuests.push(webContentsId);
        }
      },
      // A click on a still board. A test sets window.__mockArtifactPick to the
      // element it wants found; with none set the point holds nothing.
      pickElement: async function () {
        if (typeof window !== 'undefined' && window.__mockArtifactPick) return JSON.parse(JSON.stringify(window.__mockArtifactPick));
        return null;
      },
      openSettings: async function () {
        if (typeof window !== 'undefined') window.__mockArtifactsSettingsOpened = true;
      },
      // A test plays main's ask with __mockArtifactsSettingsRequested().
      onSettingsRequested: function (callback) {
        if (typeof window === 'undefined') return function () {};
        if (!window.__mockArtifactsSettingsListeners) {
          window.__mockArtifactsSettingsListeners = [];
          window.__mockArtifactsSettingsRequested = function () {
            window.__mockArtifactsSettingsListeners.slice().forEach(function (listener) { listener(); });
          };
        }
        window.__mockArtifactsSettingsListeners.push(callback);
        // An unmounted listener stops hearing the push, as the preload's does.
        return function () {
          var index = window.__mockArtifactsSettingsListeners.indexOf(callback);
          if (index !== -1) window.__mockArtifactsSettingsListeners.splice(index, 1);
        };
      },
      // Main merges the edit with a rule an agent added since it was opened. No agent writes here
      // behind an open dialog, so the edit's own changes are what main would store.
      saveDesignGuide: async function (edit) {
        rejectConfigSetIfConfigured();
        config = deepMerge(config, { artifacts: { designGuideChanges: JSON.parse(JSON.stringify(edit.changes)) } });
        return configSetResult();
      },
      // A test plays an agent's change with __mockDesignGuideChanged(changes, summary, taskId). A
      // Command Terminal's has no task.
      onDesignGuideChanged: function (callback) {
        if (typeof window === 'undefined') return function () {};
        if (!window.__mockDesignGuideListeners) {
          window.__mockDesignGuideListeners = [];
          window.__mockDesignGuideChanged = function (changes, summary, taskId) {
            config = deepMerge(config, { artifacts: { designGuideChanges: changes } });
            window.__mockDesignGuideListeners.slice().forEach(function (listener) { listener(taskId ? { summary: summary, taskId: taskId } : { summary: summary }); });
          };
        }
        window.__mockDesignGuideListeners.push(callback);
        return function () {
          var index = window.__mockDesignGuideListeners.indexOf(callback);
          if (index !== -1) window.__mockDesignGuideListeners.splice(index, 1);
        };
      },
      onLiveLinkEscape: function (callback) {
        liveLinkEscapeListeners.push(callback);
        return function () {
          liveLinkEscapeListeners = liveLinkEscapeListeners.filter(function (listener) { return listener !== callback; });
        };
      },
      delete: async function (taskId, artifactId, projectId) {
        var artifacts = localArtifactsOf(taskId);
        if (!artifacts.some(function (entry) { return entry.id === artifactId; })) throw new Error('That artifact is gone.');
        localArtifactsByTask[taskId] = artifacts.filter(function (entry) { return entry.id !== artifactId; });
        announceLocalArtifactChange(projectId, taskId, artifactId);
      },
      onChanged: function (callback) {
        localArtifactListeners.push(callback);
        return function () {
          localArtifactListeners = localArtifactListeners.filter(function (listener) { return listener !== callback; });
        };
      },
    },

    attachments: {
      list: async function (taskId) {
        return attachments.filter(function (a) {
          return a.task_id === taskId;
        });
      },
      add: async function (input) {
        var attachment = {
          id: uuid(),
          task_id: input.task_id,
          filename: input.filename,
          file_path: '/mock/attachments/' + input.filename,
          media_type: input.media_type,
          size_bytes: input.data ? input.data.length : 0,
          created_at: now(),
        };
        attachments.push(attachment);
        return attachment;
      },
      remove: async function (id) {
        attachments = attachments.filter(function (a) {
          return a.id !== id;
        });
      },
      getDataUrl: async function (id) {
        var att = attachments.find(function (a) { return a.id === id; });
        if (!att) throw new Error('Attachment not found: ' + id);
        // Return a 1x1 transparent PNG as a data URL for testing
        return 'data:' + att.media_type + ';base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      },
      open: async function () {
        return '';
      },
    },

    swimlanes: {
      list: async function (projectId) {
        hydrateSeededSwimlanePatches();
        // A row that carries a projectId belongs to that project only (the real DB is per
        // project); a row without one stays global, so single-project specs are unchanged.
        // `projectId` reads another project's board, as main's swimlane:list does.
        var boardProjectId = projectId || currentProjectId;
        return swimlanes.filter(function (s) {
          return !s.projectId || s.projectId === boardProjectId;
        }).sort(function (a, b) {
          return a.position - b.position;
        }).map(function (s) {
          return mockLaneRow(s, boardProjectId);
        });
      },
      create: async function (input, projectId) {
        mockRefuseUnlessOpen(projectId);
        var swimlane = {
          id: uuid(),
          name: input.name,
          description: input.description ?? null,
          role: null,
          color: input.color || '#71717a',
          icon: input.icon || null,
          is_archived: input.is_archived || false,
          is_ghost: input.is_ghost || false,
          permission_mode: input.permission_mode || null,
          auto_spawn: (input.auto_spawn !== undefined && input.auto_spawn !== null) ? input.auto_spawn : true,
          auto_command: input.auto_command || null,
          auto_command_mode: input.auto_command_mode || 'immediate',
          first_message_enabled: input.first_message_enabled ?? true,
          first_message: input.first_message ?? null,
          first_message_filter: mockNormalizeTaskFilter(input.first_message_filter),
          first_message_condition: typeof input.first_message_condition === 'string' && input.first_message_condition.trim() !== '' ? input.first_message_condition.trim() : null,
          plan_exit_target_id: input.plan_exit_target_id || null,
          plan_approval: input.plan_approval === 'automatic' ? 'automatic' : 'manual',
          agent_override: input.agent_override || null,
          model_override: input.model_override || null,
          effort_override: input.effort_override || null,
          handoff_context: input.handoff_context !== undefined ? input.handoff_context : false,
          session_target: input.session_target ?? 'main',
          session_spawn_strategy: input.session_spawn_strategy ?? 'create_or_resume',
          max_agents: input.max_agents ?? null,
          position: swimlanes.length,
          created_at: now(),
        };
        // On a board whose rows carry a projectId, a new column belongs to the open one.
        if (swimlanes.some(function (s) { return s.projectId; })) swimlane.projectId = currentProjectId;
        // A row every project reads names no board when it is on the home board, as a seeded row
        // does. Naming this project's would put it on a board of its own in the next one.
        var boardId = input.board_id || mockHomeBoardIdOf(currentProjectId);
        if (swimlane.projectId || boardId !== mockHomeBoardIdOf(currentProjectId)) swimlane.board_id = boardId;
        swimlanes.push(swimlane);
        return mockLaneRow(swimlane, currentProjectId);
      },
      update: async function (input, projectId) {
        mockRefuseUnlessOpen(projectId);
        var idx = swimlanes.findIndex(function (s) {
          return s.id === input.id;
        });
        if (idx >= 0) {
          // Main's SwimlaneRepository.update applies only the keys that are not
          // undefined (null still clears), so a key the renderer sends as
          // undefined keeps the stored value here too.
          var applied = {};
          Object.keys(input).forEach(function (key) {
            if (input[key] !== undefined) applied[key] = input[key];
          });
          if (applied.first_message_filter !== undefined) applied.first_message_filter = mockNormalizeTaskFilter(applied.first_message_filter);
          swimlanes[idx] = Object.assign({}, swimlanes[idx], applied);
          // The row main returns names its board, or the saved column would leave the open one.
          return mockLaneRow(swimlanes[idx], projectId || currentProjectId);
        }
        throw new Error('Swimlane not found: ' + input.id);
      },
      delete: async function (id, projectId) {
        mockRefuseUnlessOpen(projectId);
        var doomed = swimlanes.find(function (s) {
          return s.id === id;
        });
        swimlanes = swimlanes.filter(function (s) {
          return s.id !== id;
        });
        // Mirror the real handler's side effect: SWIMLANE_DELETE also prunes the
        // deleted column out of the Board Profiles (entries keyed by its uuid, and
        // any planExitTarget naming it). Without this the mock and production
        // diverge in BEHAVIOR, not just storage, so a spec asserting on
        // getBoardProfiles() after a delete would answer the wrong question.
        // Deliberately re-implemented rather than importing the shared pruner:
        // this file is plain JS evaluated in the page, with no bundler.
        if (doomed) {
          var doomedName = String(doomed.name || '').trim().toLowerCase();
          mockSetBoardProfiles(null, mockBoardProfilesFor(null).map(function (profile) {
            var nextColumns = {};
            Object.keys(profile.columns || {}).forEach(function (swimlaneId) {
              if (swimlaneId === id) return;
              var entry = profile.columns[swimlaneId];
              if (entry && typeof entry === 'object'
                && typeof entry.planExitTarget === 'string'
                && entry.planExitTarget.trim().toLowerCase() === doomedName) {
                var rest = Object.assign({}, entry);
                delete rest.planExitTarget;
                nextColumns[swimlaneId] = rest;
                return;
              }
              nextColumns[swimlaneId] = entry;
            });
            return Object.assign({}, profile, { columns: nextColumns });
          }));
        }
      },
      reorder: async function (ids, projectId) {
        mockRefuseUnlessOpen(projectId);
        ids.forEach(function (id, i) {
          var idx = swimlanes.findIndex(function (s) {
            return s.id === id;
          });
          if (idx >= 0) swimlanes[idx].position = i;
        });
      },
      onUpdatedByAgent: function (callback) {
        // Tests can fire this via window.__mockFireSwimlaneUpdatedByAgent(swimlaneId, name, projectId).
        if (!window.__mockSwimlaneUpdatedListeners) window.__mockSwimlaneUpdatedListeners = [];
        window.__mockSwimlaneUpdatedListeners.push(callback);
        if (!window.__mockFireSwimlaneUpdatedByAgent) {
          window.__mockFireSwimlaneUpdatedByAgent = function (swimlaneId, swimlaneName, projectId) {
            var listeners = (window.__mockSwimlaneUpdatedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](swimlaneId, swimlaneName, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockSwimlaneUpdatedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    },

    automations: {
      list: async function (projectId) {
        hydrateSeededAutomations();
        // A row belongs to its column's board. A column with no projectId is
        // global, as in swimlanes.list, and so are its rows.
        var boardProjectId = projectId || currentProjectId;
        // A sorted COPY: the store holds what this returns, and handing out the
        // live array would let a renderer mutation reach the mock's state.
        return automations
          .filter(function (row) {
            var column = swimlanes.find(function (s) { return s.id === row.swimlane_id; });
            return !column || !column.projectId || column.projectId === boardProjectId;
          })
          .sort(function (left, right) {
            if (left.swimlane_id !== right.swimlane_id) return left.swimlane_id < right.swimlane_id ? -1 : 1;
            // The triggers in the order a task meets them (AUTOMATION_TRIGGERS),
            // not the repository's alphabetical `ORDER BY trigger`: the renderer
            // groups by trigger itself, so only the order WITHIN a group matters.
            if (left.trigger !== right.trigger) {
              return AUTOMATION_TRIGGER_ORDER.indexOf(left.trigger) - AUTOMATION_TRIGGER_ORDER.indexOf(right.trigger);
            }
            return left.position - right.position;
          })
          .map(function (row) {
            return Object.assign({}, row, { config: Object.assign({}, row.config) });
          });
      },
      replaceForColumn: async function (swimlaneId, rows) {
        // Mirrors the repository: whole-column delete-and-insert, with position
        // assigned PER TRIGGER so the two groups never interleave.
        automations = automations.filter(function (row) {
          return row.swimlane_id !== swimlaneId;
        });
        var nextPosition = { enter: 0, turn_end: 0, exit: 0 };
        (rows || []).forEach(function (row) {
          // A trigger the repository would not know is stored as 'enter', the
          // column's original and default group; the other two are kept as sent.
          var trigger = AUTOMATION_TRIGGER_ORDER.indexOf(row.trigger) >= 0 ? row.trigger : 'enter';
          // A Text match on a turn end only, beside or instead of an Agent
          // evaluation: the repository's backstop, mirrored so a spec reads
          // back what the app would.
          var finalLine = trigger === 'turn_end' ? mockNormalizeTextMatch(row.final_line) : null;
          automations.push({
            id: row.id || uuid(),
            swimlane_id: swimlaneId,
            name: row.name,
            type: row.type,
            trigger: trigger,
            position: nextPosition[trigger],
            enabled: row.enabled !== false,
            config: Object.assign({}, row.config),
            // Null when absent, as the repository returns it. `undefined` is not
            // the same thing to a consumer: the row draws its Frequency mark (Repeat
            // with a count) for any `max_runs` that is not null, so an undefined one
            // would show a Repeat with no count and the tooltip "Frequency: at most
            // undefined times until you move the task." The Condition marks read a blank
            // condition or text match as none either way.
            condition: typeof row.condition === 'string' && row.condition.trim() !== '' ? row.condition.trim() : null,
            final_line: finalLine,
            text_match_source: finalLine !== null && row.text_match_source === 'user' ? 'user' : 'agent',
            filter: mockNormalizeTaskFilter(row.filter),
            max_runs: Number.isFinite(row.max_runs) && Math.floor(row.max_runs) >= 1 ? Math.floor(row.max_runs) : null,
            created_at: now(),
            updated_at: now(),
          });
          nextPosition[trigger] += 1;
        });
        return automations.filter(function (row) {
          return row.swimlane_id === swimlaneId;
        });
      },
      runsForTask: async function (taskId) {
        return automationRuns
          .filter(function (run) { return run.task_id === taskId; })
          .slice()
          .sort(function (left, right) { return left.started_at < right.started_at ? 1 : -1; })
          .map(function (run) { return Object.assign({}, run); });
      },
      runAgain: async function (automationId, taskId) {
        var automation = automations.find(function (row) { return row.id === automationId; });
        if (!automation) {
          return { ok: false, error: 'That automation no longer exists. It was probably deleted or renamed in the Column Manager.' };
        }
        var lane = swimlanes.find(function (row) { return row.id === automation.swimlane_id; });
        // A fresh run row, which is the half the spec asserts: a re-run must be
        // visible in the log rather than only in the toast.
        var run = {
          id: uuid(),
          automation_id: automation.id,
          automation_name: automation.name,
          type: automation.type,
          task_id: taskId,
          swimlane_id: automation.swimlane_id,
          trigger: automation.trigger,
          status: 'succeeded',
          detail: 'Ran again.',
          attempts: 1,
          started_at: now(),
          finished_at: now(),
        };
        automationRuns.push(run);
        return {
          ok: true,
          runId: run.id,
          automationName: automation.name,
          columnName: lane ? lane.name : '',
          status: 'succeeded',
          detail: run.detail,
        };
      },
      onRunFailed: function (callback) {
        // Tests can fire this via window.__mockFireAutomationRunFailed(failure),
        // where failure is an AutomationRunFailure. It throws with no subscriber,
        // so a missing App.tsx subscription fails by name instead of as a
        // toast that never shows.
        automationFailureListeners.push(callback);
        if (!window.__mockFireAutomationRunFailed) {
          window.__mockFireAutomationRunFailed = function (failure) {
            if (automationFailureListeners.length === 0) {
              throw new Error('__mockFireAutomationRunFailed called with no automations.onRunFailed listener registered');
            }
            automationFailureListeners.slice().forEach(function (listener) { listener(failure); });
          };
        }
        return function () {
          automationFailureListeners = automationFailureListeners.filter(function (entry) { return entry !== callback; });
        };
      },
      onRunsInterrupted: function (callback) {
        automationInterruptedListeners.push(callback);
        return function () {
          automationInterruptedListeners = automationInterruptedListeners.filter(function (entry) { return entry !== callback; });
        };
      },
    },

    sessions: {
      spawn: async function () {
        throw new Error('Mock: session spawn not available in UI tests');
      },
      kill: async function () {},
      // Nothing exists until a spec lists it in window.__mockLinkPaths, so a printed
      // path in the web demo is plain text. A reveal records to
      // window.__mockRevealedLinkPaths as { sessionId, printedPath }.
      resolveLinkPaths: async function (_sessionId, printedPaths) {
        const known = (typeof window !== 'undefined' && window.__mockLinkPaths) || [];
        return printedPaths.map(function (printedPath) { return known.includes(printedPath); });
      },
      revealLinkPath: async function (sessionId, printedPath) {
        if (typeof window === 'undefined') return false;
        if (!window.__mockRevealedLinkPaths) window.__mockRevealedLinkPaths = [];
        window.__mockRevealedLinkPaths.push({ sessionId: sessionId, printedPath: printedPath });
        return (window.__mockLinkPaths || []).includes(printedPath);
      },
      // Every mock session runs on this computer, so nothing is copied. A spec that needs a
      // host sets window.__mockHostFiles to a function that answers, or rejects, for a path.
      copyFileToHost: async function (_sessionId, localPath) {
        const answer = typeof window !== 'undefined' && window.__mockHostFiles;
        return answer ? answer(localPath) : null;
      },
      // Suspend and resume record, in call order, the project id each was
      // stamped with to window.__mockSuspendCalls / window.__mockResumeCalls as
      // { taskId, projectId } (`undefined` normalized to null, as backlog.demote
      // does with __mockDemoteCalls), so a spec can assert that a surface
      // hosting another project's task sends that project. Reset and reconcile
      // record the same way, to __mockResetCalls / __mockReconcileCalls.
      // resumeOnOpen records to __mockResumeOnOpenCalls and starts nothing: main
      // decides from a session record the mock does not keep, and a resume that
      // does start arrives by push.
      resumeOnOpen: async function (taskId, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockResumeOnOpenCalls) window.__mockResumeOnOpenCalls = [];
          window.__mockResumeOnOpenCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
        }
      },
      suspend: async function (taskId, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockSuspendCalls) window.__mockSuspendCalls = [];
          window.__mockSuspendCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
        }
        var session = sessions.find(function (s) { return s.taskId === taskId; });
        if (session) {
          session.status = 'suspended';
          // Main records the Pause button's pause as the user's, and its time
          // on the session record (suspended_at), which the registry row lacks.
          session.suspendedBy = 'user';
          session.mockPausedAt = new Date().toISOString();
        }
        var task = tasks.find(function (t) { return t.id === taskId; });
        if (task) {
          task.session_id = null;
          task.updated_at = now();
          // Main's session refresh (workflow-session-refresh.ts) tells the
          // Workflows view, since a pause can show the workflow Paused.
          if (task.workflow_id && typeof window !== 'undefined' && window.__mockFireWorkflowChanged) {
            var workflowEvent = { projectId: task.workflow_project_id || projectId || currentProjectId || '', workflowId: task.workflow_id };
            setTimeout(function () { window.__mockFireWorkflowChanged(workflowEvent); }, 0);
          }
        }
      },
      resume: async function (taskId, resumePrompt, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockResumeCalls) window.__mockResumeCalls = [];
          window.__mockResumeCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
        }
        // Main labels a resume "Resuming session..." until the session is up. The
        // mock pushes no spawn-progress label from this or any other method (a
        // move into a spawn column and an unarchive label in main too): it would
        // set and clear inside this one call, so nothing would render. A spec
        // that needs a label on screen fires it through __mockFireSpawnProgress.
        var newSession = {
          id: uuid(),
          taskId: taskId,
          projectId: projectId || currentProjectId || '',
          pid: Math.floor(Math.random() * 10000),
          status: 'running',
          shell: 'bash',
          cwd: '/mock/path',
          startedAt: now(),
          exitCode: null,
          resuming: true,
          isolatedSwimlaneId: null,
          agentSessionId: null,
        };
        // Main's respawn drops the task's paused rows from its registry
        // (session-spawn-flow.ts), so the resumed session is the task's only one. Main
        // sends no removal push for them: the renderer drops its copy when the new row's
        // status push lands (withSessionUpserted keeps one row per task). The removal
        // push below is the mock's own, not main's.
        // Spliced in place, not reassigned: __mockPreConfigure hands callers this array.
        for (var pausedIndex = sessions.length - 1; pausedIndex >= 0; pausedIndex--) {
          var paused = sessions[pausedIndex];
          if (paused.taskId !== taskId || paused.status !== 'suspended') continue;
          sessions.splice(pausedIndex, 1);
          if (typeof window !== 'undefined' && window.__mockFireRemoved) {
            window.__mockFireRemoved(paused.id, Object.assign({}, paused), paused.projectId);
          }
        }
        sessions.push(newSession);
        // Default activity to 'idle' on spawn (matches real backend behavior)
        activityCache[newSession.id] = 'idle';
        var task = tasks.find(function (t) { return t.id === taskId; });
        if (task) {
          task.session_id = newSession.id;
          task.updated_at = now();
          // Main's session refresh tells the Workflows view here too: the
          // paused row's removal and the new row can end a shown Paused.
          if (task.workflow_id && typeof window !== 'undefined' && window.__mockFireWorkflowChanged) {
            var resumedEvent = { projectId: task.workflow_project_id || projectId || currentProjectId || '', workflowId: task.workflow_id };
            setTimeout(function () { window.__mockFireWorkflowChanged(resumedEvent); }, 0);
          }
        }
        return newSession;
      },
      // Reset records { taskId, projectId } to window.__mockResetCalls, as suspend
      // does, so a spec can assert the project a task-detail host stamped.
      reset: async function (taskId, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockResetCalls) window.__mockResetCalls = [];
          window.__mockResetCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
        }
        sessions = sessions.filter(function (s) { return s.taskId !== taskId; });
        var task = tasks.find(function (t) { return t.id === taskId; });
        if (task) {
          task.session_id = null;
          task.updated_at = now();
        }
      },
      // Mock counterpart of main's SESSION_RECONCILE handler. Returns the
      // session whose taskId matches IF its status is 'running' or 'queued'
      // (the "live registry" view), else null. Tests can override via
      // window.electronAPI.sessions.reconcile = ... to exercise drift cases.
      // Every probe records { taskId, projectId } to window.__mockReconcileCalls,
      // like suspend and resume, so a spec can assert the project it was stamped for.
      reconcile: async function (taskId, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockReconcileCalls) window.__mockReconcileCalls = [];
          window.__mockReconcileCalls.push({ taskId: taskId, projectId: projectId === undefined ? null : projectId });
        }
        var live = sessions.find(function (s) {
          return s.taskId === taskId && (s.status === 'running' || s.status === 'queued');
        });
        return live || null;
      },
      // Call log for test assertions. Each entry is { sessionId, payload }.
      // Reset between tests via window.__mockSessionWriteCalls.length = 0.
      __writeCalls: [],
      write: async function (sessionId, payload) {
        window.electronAPI.sessions.__writeCalls.push({ sessionId: sessionId, payload: payload });
      },
      // Call log for test assertions. Each entry is { sessionId, cols, rows },
      // in call order. Mirrors the __writeCalls log above. Reset between tests
      // via window.electronAPI.sessions.__resizeCalls.length = 0.
      __resizeCalls: [],
      resize: async function (sessionId, cols, rows) {
        window.electronAPI.sessions.__resizeCalls.push({ sessionId: sessionId, cols: cols, rows: rows });
        // Tests can force the result (e.g. { colsChanged: false, refused: true }
        // to exercise the width-drift refusal hold) via window.__mockResizeResult.
        return window.__mockResizeResult || { colsChanged: false };
      },
      // Call log for test assertions. Each entry is a session id, in call order.
      __resetTerminalCalls: [],
      resetTerminal: async function (sessionId) {
        window.electronAPI.sessions.__resetTerminalCalls.push(sessionId);
        // Off unless a spec sets it: main rejects when the session went away.
        if (window.__mockResetTerminalReject) throw new Error('Session not found');
      },
      // The find bar's history view. No agent here declares one, so a session
      // answers 'unsupported' unless a spec stands in for the agent through
      // window.__mockHistoryView[sessionId] = { conversation, screen }: open
      // leaves the alternate screen and writes `conversation`, close returns to
      // it and draws `screen`, as Claude Code's Ctrl+O and `[` do. Two optional
      // fields shape the answer. `result` (anything but 'opened') answers that
      // and writes nothing, as an agent that could not open the view does.
      // `hold: true` keeps the answer pending until the spec calls
      // window.__mockHistoryHolds[sessionId][n]() for the nth held open, so it
      // can observe loading, or close the bar before the answer lands.
      __historyViewCalls: [],
      openHistoryView: async function (sessionId) {
        window.electronAPI.sessions.__historyViewCalls.push({ sessionId: sessionId, action: 'open' });
        var standIn = (window.__mockHistoryView || {})[sessionId];
        if (!standIn) return 'unsupported';
        if (standIn.hold) {
          await new Promise(function (resolve) {
            window.__mockHistoryHolds = window.__mockHistoryHolds || {};
            (window.__mockHistoryHolds[sessionId] = window.__mockHistoryHolds[sessionId] || []).push(resolve);
          });
        }
        if (standIn.result && standIn.result !== 'opened') return standIn.result;
        // A screen clear only, as Claude Code writes it: the scrollback keeps
        // whatever an earlier write-out left there.
        if (window.__mockFireSessionData) window.__mockFireSessionData(sessionId, '\x1b[?1049l\x1b[2J\x1b[H' + standIn.conversation);
        return 'opened';
      },
      closeHistoryView: async function (sessionId) {
        window.electronAPI.sessions.__historyViewCalls.push({ sessionId: sessionId, action: 'close' });
        var standIn = (window.__mockHistoryView || {})[sessionId];
        if (standIn && window.__mockFireSessionData) window.__mockFireSessionData(sessionId, '\x1b[?1049h\x1b[2J\x1b[H' + standIn.screen);
      },
      list: async function () {
        return sessions;
      },
      // Per-session replay delay, in ms, via window.__mockScrollbackDelayMs
      // keyed by session id. Real main deliberately waits 150-400ms here while
      // the agent TUI's repaint settles (see pty-buffer-manager.ts), and that
      // wait is what makes the ORDER in which two concurrently mounting
      // terminals finish replaying nondeterministic. Without a way to control
      // that order a spec cannot reproduce the arrival-focus race at all.
      // Every call is logged to window.__mockScrollbackCalls as
      // { sessionId, delay }, so a spec can prove AFTER the fact that a replay
      // it meant to delay actually took the delayed path. That matters because
      // the assertions a delay enables ("the late terminal did not steal
      // focus") all still pass if the delay silently stops applying - a renamed
      // session id, a changed mock - leaving the race unexercised and the spec
      // vacuously green. Checking the log is deterministic; watching for the
      // transient replay veil to prove the same thing is not, and fails on CI.
      //
      // A delay is a RACE against whatever the spec does meanwhile (open a
      // dialog, open a panel), and it loses on a loaded runner. For an order the
      // spec must control, set window.__mockScrollbackGate = { [sessionId]: promise }:
      // every replay for that session also awaits the promise, so the spec
      // releases it (resolves it) once the surface it opened is confirmed up. One
      // promise per session, never replaced, so after the release every later
      // call passes straight through. The log entry's `gated` flag lets a spec
      // prove the gate really held the call. Opt-in: with no gate set, behavior
      // is exactly the delay above.
      getScrollback: async function (sessionId) {
        var delay = (window.__mockScrollbackDelayMs || {})[sessionId] || 0;
        var gate = (window.__mockScrollbackGate || {})[sessionId] || null;
        window.__mockScrollbackCalls = window.__mockScrollbackCalls || [];
        window.__mockScrollbackCalls.push({ sessionId: sessionId, delay: delay, gated: gate !== null });
        if (delay > 0) {
          await new Promise(function (resolve) { setTimeout(resolve, delay); });
        }
        if (gate) {
          await gate;
        }
        return '';
      },
      getFirstOutput: async function () {
        // A test that needs main to have seen an agent on screen seeds
        // window.__mockFirstOutputSessions = { <sessionId>: true }, since a sync takes the keyset from here.
        return Object.assign({}, window.__mockFirstOutputSessions || {});
      },
      getUsage: async function (/* projectId */) {
        return {};
      },
      onData: function (callback) {
        // Tests can push live PTY data via window.__mockFireSessionData(sessionId, data),
        // which routes through the incoming-write-queue into the mounted xterm instance.
        if (!window.__mockDataListeners) window.__mockDataListeners = [];
        window.__mockDataListeners.push(callback);
        if (!window.__mockFireSessionData) {
          window.__mockFireSessionData = function (sessionId, data) {
            var listeners = (window.__mockDataListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, data); }
          };
        }
        return function () {
          var listeners = window.__mockDataListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      ackData: function () {
        // No-op in the headless mock: backpressure pause/resume has no PTY here.
      },
      onPtyResized: function (callback) {
        // Tests can fire the width-drift echo via
        // window.__mockFirePtyResized(sessionId, cols, rows, origin).
        if (!window.__mockPtyResizedListeners) window.__mockPtyResizedListeners = [];
        window.__mockPtyResizedListeners.push(callback);
        if (!window.__mockFirePtyResized) {
          window.__mockFirePtyResized = function (sessionId, cols, rows, origin) {
            var listeners = (window.__mockPtyResizedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, cols, rows, origin || 'desktop'); }
          };
        }
        return function () {
          var listeners = window.__mockPtyResizedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onFirstOutput: function (callback) {
        // Tests can fire this via window.__mockFireFirstOutput(sessionId).
        if (!window.__mockFirstOutputListeners) window.__mockFirstOutputListeners = [];
        window.__mockFirstOutputListeners.push(callback);
        if (!window.__mockFireFirstOutput) {
          window.__mockFireFirstOutput = function (sessionId) {
            var listeners = (window.__mockFirstOutputListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId); }
          };
        }
        return function () {
          var listeners = window.__mockFirstOutputListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onExit: function (callback) {
        // Tests can fire this via
        // window.__mockFireExit(sessionId, exitCode, projectId, intentional).
        if (!window.__mockExitListeners) window.__mockExitListeners = [];
        window.__mockExitListeners.push(callback);
        if (!window.__mockFireExit) {
          window.__mockFireExit = function (sessionId, exitCode, projectId, intentional) {
            var listeners = (window.__mockExitListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, exitCode, projectId, intentional); }
          };
        }
        // A demo scene reaches an in-app toast by seeding the PUSH that raises
        // it, never the toast store: App.tsx's own subscription decides, gated
        // on notifications.toasts.onAgentCrash, exactly as on the desktop.
        // Fired once, on the first registration, because a scene is data and
        // has no way to call a function.
        if (window.__mockInitialExit && !window.__mockInitialExitFired) {
          window.__mockInitialExitFired = true;
          var exitSeed = window.__mockInitialExit;
          // Deferred a task, so the callback this call is installing receives it.
          // It reaches THAT callback only, where real main broadcasts SESSION_EXIT
          // to every listener on the channel. Enough for the scenes that seed it
          // (App.tsx is the sole subscriber when the toast scene boots), but a
          // scene that opened a Command Terminal first would have its own
          // onExit registration consume the one-shot and App.tsx would see
          // nothing. Fan out over __mockExitListeners if that scene ever exists.
          window.setTimeout(function () {
            callback(exitSeed.sessionId, exitSeed.exitCode || 0, exitSeed.projectId || null, false);
          }, 0);
        }
        return function () {
          var listeners = window.__mockExitListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onStatus: function (callback) {
        // Tests can fire this via window.__mockFireStatus(sessionId, session).
        if (!window.__mockStatusListeners) window.__mockStatusListeners = [];
        window.__mockStatusListeners.push(callback);
        if (!window.__mockFireStatus) {
          window.__mockFireStatus = function (sessionId, session) {
            var listeners = (window.__mockStatusListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, session); }
            notePausedStatus(sessionId, session);
          };
        }
        return function () {
          var listeners = window.__mockStatusListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      // Seeded by a spec through window.__mockQueueSnapshot, or pushed with
      // window.__mockFireQueueChanged(snapshot). Main builds the real one from
      // its queue and each project's database, which this mock does not model.
      getQueueSnapshot: async function () {
        return window.__mockQueueSnapshot || { columns: [], global: [] };
      },
      onQueueChanged: function (callback) {
        window.__mockFireQueueChanged = function (snapshot) {
          window.__mockQueueSnapshot = snapshot;
          callback(snapshot);
        };
        return function () { window.__mockFireQueueChanged = undefined; };
      },
      onRemoved: function (callback) {
        // Tests can fire this via window.__mockFireRemoved(sessionId, session, projectId).
        // The mock's own tasks.move fires it for a move into a todo-role
        // column, mirroring SessionManager.remove() on the main side. The third
        // argument matches the real preload, which forwards session.projectId.
        if (!window.__mockRemovedListeners) window.__mockRemovedListeners = [];
        window.__mockRemovedListeners.push(callback);
        if (!window.__mockFireRemoved) {
          window.__mockFireRemoved = function (sessionId, session, projectId) {
            var listeners = (window.__mockRemovedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, session, projectId); }
            notePausedRemoved(sessionId);
          };
        }
        return function () {
          var listeners = window.__mockRemovedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onUsage: function (callback) {
        // Tests can fire this via window.__mockFireUsage(sessionId, usage, projectId).
        if (!window.__mockUsageListeners) window.__mockUsageListeners = [];
        window.__mockUsageListeners.push(callback);
        if (!window.__mockFireUsage) {
          window.__mockFireUsage = function (sessionId, usage, projectId) {
            var listeners = (window.__mockUsageListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, usage, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockUsageListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      getMessageTrails: async function () {
        return Object.assign({}, messageTrailCache);
      },
      onMessageTrail: function (callback) {
        // Tests can fire this via
        // window.__mockFireMessageTrail(sessionId, entries, projectId).
        if (!window.__mockMessageTrailListeners) window.__mockMessageTrailListeners = [];
        window.__mockMessageTrailListeners.push(callback);
        if (!window.__mockFireMessageTrail) {
          window.__mockFireMessageTrail = function (sessionId, entries, projectId) {
            messageTrailCache[sessionId] = entries;
            var listeners = (window.__mockMessageTrailListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, entries, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockMessageTrailListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      getActivity: async function (/* projectId */) {
        return Object.assign({}, activityCache);
      },
      getActivityReason: async function (sessionId) {
        // The seeded reason, or null: the production "session unknown" path.
        return activityReasonCache[sessionId] || null;
      },
      getActivityReasons: async function (/* projectId */) {
        // Batch reason map; mirrors getActivity's mock.
        return Object.assign({}, activityReasonCache);
      },
      getActivityStats: async function (sessionId) {
        // Debug overlay only; UI tests rarely need this. Returning null
        // mirrors the production "session unknown" path, which is also what a
        // session with no seeded snapshot gets. The web build seeds
        // `activityStatsCache` from the sample install so the overlay has
        // something real to draw; see demo-dataset.ts.
        return activityStatsCache[sessionId] || null;
      },
      onActivity: function (callback) {
        // Tests can fire this via
        // window.__mockFireActivity(sessionId, state, reason, projectId, taskId).
        if (!window.__mockActivityListeners) window.__mockActivityListeners = [];
        window.__mockActivityListeners.push(callback);
        if (!window.__mockFireActivity) {
          window.__mockFireActivity = function (sessionId, state, reason, projectId, taskId) {
            var listeners = (window.__mockActivityListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, state, reason, projectId, taskId); }
          };
        }
        return function () {
          var listeners = window.__mockActivityListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      getEvents: async function (sessionId) {
        return eventCache[sessionId] || [];
      },
      getEventsCache: async function (/* projectId */) {
        return Object.assign({}, eventCache);
      },
      onEvent: function () {
        return noop;
      },
      onIdleTimeout: function (callback) {
        // Tests can fire this via
        // window.__mockFireIdleTimeout(sessionId, taskId, minutes, projectId).
        // The unsubscribe splices, so a StrictMode double mount does not leave
        // two live listeners behind (and two toasts per push).
        if (!window.__mockIdleTimeoutListeners) window.__mockIdleTimeoutListeners = [];
        window.__mockIdleTimeoutListeners.push(callback);
        if (!window.__mockFireIdleTimeout) {
          window.__mockFireIdleTimeout = function (sessionId, taskId, minutes, projectId) {
            var listeners = (window.__mockIdleTimeoutListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](sessionId, taskId, minutes, projectId); }
          };
        }
        return function () {
          var listeners = window.__mockIdleTimeoutListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      getSummary: async function (taskId) {
        return summaryCache[taskId] || null;
      },
      listSummaries: async function () {
        return Object.assign({}, summaryCache);
      },
      getTaskReport: async function (_projectId, taskId) {
        if (Object.prototype.hasOwnProperty.call(taskReportCache, taskId)) return taskReportCache[taskId];
        return hydrateSeededTaskReport(taskId) || buildMockTaskReport(taskId);
      },
      // The route the report's Route card draws, read through the bridge's
      // getTaskReport at call time (not a closure, and not `this`, so it holds
      // however the method is bound) so a spec's or the web demo's report
      // override feeds the conversation window's tabs too. A spec that wants a
      // route with no report behind it sets window.__mockTaskRoutes[taskId].
      getTaskRoute: async function (projectId, taskId) {
        var routes = window.__mockTaskRoutes;
        if (routes && Object.prototype.hasOwnProperty.call(routes, taskId)) return routes[taskId];
        var report = await window.electronAPI.sessions.getTaskReport(projectId, taskId);
        return (report && report.route) || [];
      },
      getTaskLastMessage: async function (_projectId, taskId) {
        return Object.prototype.hasOwnProperty.call(taskLastMessages, taskId) ? taskLastMessages[taskId] : null;
      },
      getToolBreakdown: async function (_sessionId) {
        // Live telemetry is not captured in UI tests; specs that need a
        // breakdown override this stub per-test.
        return [];
      },
      getToolResultTokens: async function (_sessionId) {
        // No transcript exists in the mock, which is main's null answer for an
        // agent with no readable transcript. Specs override it per-test.
        return null;
      },
      spawnTransient: async function (input) {
        // Call log for assertions: window.__mockSpawnTransientCalls.
        if (typeof window !== 'undefined') {
          window.__mockSpawnTransientCalls = window.__mockSpawnTransientCalls || [];
          window.__mockSpawnTransientCalls.push(Object.assign({}, input));
        }
        var id = crypto.randomUUID();
        var branch = input.branch || 'main';
        // Main resumes the conversation on its own agent, and a resumed terminal
        // holds that conversation (and counts as used) from its first frame.
        var resumeId = input.resumeAgentSessionId || null;
        if (input.boardPromptId) {
          var promptProject = projects.find(function (project) { return project.id === input.projectId; });
          var promptOrder = promptProject ? mockPromptOrder(mockPromptFilesFor(promptProject.path)) : [];
          if (promptOrder.indexOf(input.boardPromptId) === -1) {
            throw new Error('That prompt is no longer saved in this project.');
          }
        }
        // Mirrors main's allocation (startCommandTerminal): a requested slot is
        // honored, and a start that names none takes the project's lowest free one.
        var slot = input.slot || null;
        var usedSlots = sessions
          .filter(function (existing) { return existing.transient && !existing.workflowId && existing.projectId === input.projectId && existing.status !== 'exited'; })
          .map(function (existing) { return existing.commandTerminalSlot; });
        // As Electron delivers main's refusal: the window acts on the class name.
        if (slot && usedSlots.indexOf(slot) !== -1) {
          throw new Error("Error invoking remote method 'session:spawnTransient': CommandTerminalSlotTakenError: Command Terminal "
            + slot.replace('slot-', '') + ' is already running.');
        }
        if (!slot) {
          for (var slotNumber = 1; slotNumber <= 4 && !slot; slotNumber += 1) {
            if (usedSlots.indexOf('slot-' + slotNumber) === -1) slot = 'slot-' + slotNumber;
          }
        }
        if (!slot) throw new Error('This project already has four Command Terminals.');
        var session = {
          id: id,
          taskId: id,
          projectId: input.projectId,
          pid: null,
          status: 'running',
          shell: '/bin/bash',
          cwd: '/mock/project',
          startedAt: new Date().toISOString(),
          exitCode: null,
          resuming: false,
          transient: true,
          // Main stamps the slot and the RESOLVED branch onto the session row, and
          // the renderer re-pairs a surviving PTY to its window by that slot after
          // a reload. Omitting them here would let a UI test pass against a row
          // shape production never produces.
          commandTerminalSlot: slot,
          commandTerminalBranch: branch,
          commandTerminalLabel: null,
          isolatedSwimlaneId: null,
          agentSessionId: resumeId,
        };
        if (resumeId) {
          session.resuming = true;
          session.hasUserInput = true;
        }
        if (input.boardPromptId) session.hasUserInput = true;
        sessions.push(session);
        if (input.boardPromptId && window.__mockFireStatus) window.__mockFireStatus(id, Object.assign({}, session));
        return { session: session, slot: slot, branch: branch };
      },
      setTransientBranch: async function (sessionId, branch) {
        // Mirrors main: the renderer re-derives the branch from live HEAD and
        // main records the newest reading (LAST write wins; main names a
        // terminal itself, first write wins).
        // Call log for assertions: window.__mockSetTransientBranchCalls.
        if (typeof window !== 'undefined') {
          window.__mockSetTransientBranchCalls = window.__mockSetTransientBranchCalls || [];
          window.__mockSetTransientBranchCalls.push({ sessionId: sessionId, branch: branch });
        }
        var session = sessions.find(function (session) { return session.id === sessionId; });
        var trimmed = (branch || '').trim();
        if (trimmed && session && session.transient) {
          session.commandTerminalBranch = trimmed;
        }
      },
      // Mirrors SessionManager.renameCommandTerminal: the name on one line,
      // trimmed and cut to 64; empty or the slot's own title clears it. The
      // terminal is marked named by the user either way, and the row goes out
      // on the status push, as main's session-changed does.
      // Call log for assertions: window.__mockRenameTransientCalls.
      // A saved prompt sent to a running Command Terminal. Calls are recorded in
      // window.__mockSendTerminalPromptCalls as { sessionId, promptId }. Main
      // refuses a session that is not a running terminal, and so does this.
      sendBoardPrompt: async function (sessionId, promptId) {
        if (typeof window !== 'undefined') {
          window.__mockSendTerminalPromptCalls = window.__mockSendTerminalPromptCalls || [];
          window.__mockSendTerminalPromptCalls.push({ sessionId: sessionId, promptId: promptId });
        }
        var terminal = sessions.find(function (candidate) { return candidate.id === sessionId; });
        if (!terminal || !terminal.transient || terminal.workflowId || terminal.status !== 'running') {
          throw new Error('That Command Terminal is no longer running.');
        }
        return { outcome: 'sent' };
      },
      renameTransient: async function (sessionId, name) {
        if (typeof window !== 'undefined') {
          window.__mockRenameTransientCalls = window.__mockRenameTransientCalls || [];
          window.__mockRenameTransientCalls.push({ sessionId: sessionId, name: name });
        }
        var session = sessions.find(function (candidate) { return candidate.id === sessionId; });
        if (!session || !session.transient || session.workflowId) return false;
        var line = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 64).replace(/[\uD800-\uDBFF]$/, '').trim();
        var slotMatch = /^slot-(\d+)$/.exec(session.commandTerminalSlot || '');
        var slotTitle = slotMatch ? 'Command Terminal ' + slotMatch[1] : 'Command Terminal';
        var label = !line || line === slotTitle ? null : line;
        var changed = (session.commandTerminalLabel || null) !== label;
        if (!changed && session.commandTerminalNamedByUser) return false;
        session.commandTerminalLabel = label;
        session.commandTerminalNamedByUser = true;
        if (typeof window !== 'undefined' && window.__mockFireStatus) {
          window.__mockFireStatus(sessionId, Object.assign({}, session));
        }
        return changed;
      },
      // A project's earlier Command Terminal conversations. Seed with
      // window.__mockCommandTerminalHistory = { [projectId]: CommandTerminalHistoryEntry[] };
      // nothing seeded answers an empty list, as a project with no ended
      // terminals does.
      // A test holds the restore open with `window.__mockCommandTerminalRestoreGate`,
      // a promise, to drive a panel opened while main is still restoring.
      waitForCommandTerminalRestore: async function () {
        var gate = typeof window !== 'undefined' && window.__mockCommandTerminalRestoreGate;
        if (gate) await gate;
        // The restore is over, never cut off at main's ceiling.
        return true;
      },
      listCommandTerminalHistory: async function (projectId) {
        var seeded = typeof window !== 'undefined' && window.__mockCommandTerminalHistory;
        var entries = (seeded && seeded[projectId]) || [];
        return entries.slice();
      },
      // Mirrors CommandTerminalHistory.rename: one line, cut to 64, empty
      // clears, and the changed push goes out. Call log for assertions:
      // window.__mockRenameCommandTerminalHistoryCalls.
      renameCommandTerminalHistory: async function (projectId, agentSessionId, name) {
        if (typeof window === 'undefined') return false;
        window.__mockRenameCommandTerminalHistoryCalls = window.__mockRenameCommandTerminalHistoryCalls || [];
        window.__mockRenameCommandTerminalHistoryCalls.push({ projectId: projectId, agentSessionId: agentSessionId, name: name });
        // window.__mockCommandTerminalHistoryRefusal = { rename: 'refuse' | 'reject', message?: string }:
        // 'refuse' answers false as main does when a terminal holds the conversation;
        // 'reject' throws, with `message` as the decorated text Electron would hand over.
        var renameRefusal = window.__mockCommandTerminalHistoryRefusal;
        if (renameRefusal && renameRefusal.rename === 'reject') {
          throw new Error(renameRefusal.message || 'the conversation could not be saved');
        }
        if (renameRefusal && renameRefusal.rename === 'refuse') return false;
        var seeded = window.__mockCommandTerminalHistory;
        var entries = (seeded && seeded[projectId]) || [];
        var entry = entries.find(function (candidate) { return candidate.agentSessionId === agentSessionId; });
        if (!entry) return false;
        var line = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 64).trim();
        entry.label = line || null;
        if (window.__mockFireCommandTerminalHistoryChanged) window.__mockFireCommandTerminalHistoryChanged(projectId);
        return true;
      },
      // Mirrors CommandTerminalHistory.remove: the row goes and the changed push fires.
      removeCommandTerminalHistory: async function (projectId, agentSessionId) {
        if (typeof window === 'undefined') return false;
        // Call log for assertions: window.__mockRemoveCommandTerminalHistoryCalls. The same
        // window.__mockCommandTerminalHistoryRefusal knob as rename, under `remove`.
        window.__mockRemoveCommandTerminalHistoryCalls = window.__mockRemoveCommandTerminalHistoryCalls || [];
        window.__mockRemoveCommandTerminalHistoryCalls.push({ projectId: projectId, agentSessionId: agentSessionId });
        var removeRefusal = window.__mockCommandTerminalHistoryRefusal;
        if (removeRefusal && removeRefusal.remove === 'reject') {
          throw new Error(removeRefusal.message || 'the conversation could not be removed');
        }
        if (removeRefusal && removeRefusal.remove === 'refuse') return false;
        var seeded = window.__mockCommandTerminalHistory;
        var entries = (seeded && seeded[projectId]) || [];
        var index = entries.findIndex(function (candidate) { return candidate.agentSessionId === agentSessionId; });
        if (index === -1) return false;
        entries.splice(index, 1);
        if (window.__mockFireCommandTerminalHistoryChanged) window.__mockFireCommandTerminalHistoryChanged(projectId);
        return true;
      },
      // A project's conversation text, as the search index would answer it. Seed
      // window.__mockCommandTerminalHistoryText = { [agentSessionId]: text }, and
      // window.__mockCommandTerminalHistoryIndexingOff = true for indexing off.
      // window.__mockHoldCommandTerminalHistorySearch = true keeps the answer
      // until window.__mockReleaseCommandTerminalHistorySearch() is called.
      searchCommandTerminalHistory: async function (projectId, query) {
        if (typeof window === 'undefined') return { indexingOff: false, hits: [] };
        if (window.__mockCommandTerminalHistoryIndexingOff) return { indexingOff: true, hits: [] };
        // window.__mockHoldCommandTerminalHistorySearchPerQuery = true parks each query's
        // answer on its own, released by window.__mockHeldCommandTerminalHistorySearches[query](),
        // so a slow answer for an older query can land after a newer one.
        if (window.__mockHoldCommandTerminalHistorySearchPerQuery) {
          await new Promise(function (resolve) {
            window.__mockHeldCommandTerminalHistorySearches = window.__mockHeldCommandTerminalHistorySearches || {};
            window.__mockHeldCommandTerminalHistorySearches[String(query).trim()] = resolve;
          });
        }
        if (window.__mockHoldCommandTerminalHistorySearch) {
          await new Promise(function (resolve) { window.__mockReleaseCommandTerminalHistorySearch = resolve; });
        }
        var texts = window.__mockCommandTerminalHistoryText || {};
        var needle = String(query).trim().toLowerCase();
        var hits = [];
        if (needle) {
          Object.keys(texts).forEach(function (agentSessionId) {
            var text = texts[agentSessionId];
            var start = text.toLowerCase().indexOf(needle);
            if (start < 0) return;
            hits.push({ agentSessionId: agentSessionId, snippet: text, matchStart: start, matchEnd: start + needle.length });
          });
        }
        return { indexingOff: false, hits: hits };
      },
      // Tests fire it via window.__mockFireCommandTerminalHistoryChanged(projectId).
      onCommandTerminalHistoryChanged: function (callback) {
        if (typeof window === 'undefined') return function () {};
        if (!window.__mockCommandTerminalHistoryListeners) window.__mockCommandTerminalHistoryListeners = [];
        window.__mockCommandTerminalHistoryListeners.push(callback);
        window.__mockFireCommandTerminalHistoryChanged = function (projectId) {
          (window.__mockCommandTerminalHistoryListeners || []).forEach(function (listener) { listener(projectId); });
        };
        return function () {
          window.__mockCommandTerminalHistoryListeners = (window.__mockCommandTerminalHistoryListeners || [])
            .filter(function (listener) { return listener !== callback; });
        };
      },
      startShell: async function (projectId, owner) {
        // Mirrors main's startShellPane: one live shell per owner, a transient
        // session under its own id, announced on the status push.
        var existing = sessions.find(function (s) {
          if (!s.shellFor || s.projectId !== projectId || s.status === 'exited') return false;
          return owner.kind === 'task'
            ? s.shellFor.kind === 'task' && s.shellFor.taskId === owner.taskId
            : s.shellFor.kind === 'command-terminal' && s.shellFor.slot === owner.slot;
        });
        if (existing) return existing;
        // Where main starts it: a task's worktree, else the project folder.
        var shellProject = projects.find(function (p) { return p.id === projectId; });
        var shellTask = owner.kind === 'task' ? tasks.find(function (t) { return t.id === owner.taskId; }) : null;
        var shellCwd = (shellTask && shellTask.worktree_path) || (shellProject && shellProject.path) || '/mock/project';
        var shellSession = {
          id: 'shell-' + Math.random().toString(36).slice(2, 10),
          taskId: 'shell-task-' + Math.random().toString(36).slice(2, 10),
          projectId: projectId,
          pid: null,
          status: 'running',
          shell: 'bash',
          cwd: shellCwd,
          startedAt: new Date().toISOString(),
          exitCode: null,
          resuming: false,
          transient: true,
          shellFor: owner.kind === 'task' ? { kind: 'task', taskId: owner.taskId } : { kind: 'command-terminal', slot: owner.slot },
        };
        sessions.push(shellSession);
        if (typeof window !== 'undefined') {
          if (window.__mockFireStatus) window.__mockFireStatus(shellSession.id, shellSession);
          // Tests end a shell the way typing `exit` does: main's PTY exit
          // removes the row, and remove() announces it on session-removed.
          window.__mockShellExit = function (sessionId) {
            var shellIndex = sessions.findIndex(function (s) { return s.id === sessionId && !!s.shellFor; });
            if (shellIndex === -1) return;
            var ended = sessions.splice(shellIndex, 1)[0];
            if (window.__mockFireRemoved) window.__mockFireRemoved(ended.id, Object.assign({}, ended, { status: 'exited' }), ended.projectId);
          };
        }
        return shellSession;
      },
      killTransient: async function (sessionId, options) {
        var index = sessions.findIndex(function (s) { return s.id === sessionId; });
        if (index === -1) return;
        var removed = sessions.splice(index, 1)[0];
        // Mirrors main's endCommandTerminal, whose remove() announces the
        // removal, so a spec sees the push a desktop Stop really produces.
        if (typeof window !== 'undefined' && window.__mockFireRemoved) {
          window.__mockFireRemoved(sessionId, removed, removed.projectId);
        }
        // And main's Command Terminal browser cleanup, which a final end runs and
        // a respawn (a branch switch, a resume in place) skips: the slot's pane is
        // closed through the same push an agent's close_pane uses.
        var respawn = !!(options && options.respawn);
        if (!respawn && removed.commandTerminalSlot && removed.projectId) {
          var ownerKey = 'command-terminal::' + removed.projectId + '::' + removed.commandTerminalSlot;
          delete commandTerminalBrowserStates[removed.projectId + '::' + removed.commandTerminalSlot];
          delete browserUrls[ownerKey];
          browserPaneCloseSubscribers.slice().forEach(function (callback) {
            callback(removed.projectId, [ownerKey]);
          });
        }
      },
      // Call log for test assertions. Each entry is the string[] of session IDs
      // passed to setFocused. Reset between tests via:
      //   window.electronAPI.sessions.__setFocusedCalls.length = 0;
      __setFocusedCalls: [],
      setFocused: async function (sessionIds) {
        window.electronAPI.sessions.__setFocusedCalls.push(sessionIds.slice());
      },
      // Which sessions have an xterm mounted, published by every terminal's
      // mount effect (terminal-mount-registry). Same call-log shape as
      // setFocused above.
      __setMountedCalls: [],
      setMounted: async function (sessionIds) {
        window.electronAPI.sessions.__setMountedCalls.push(sessionIds.slice());
      },
      __notifyUserInterruptCalls: [],
      notifyUserInterrupt: async function (sessionId) {
        window.electronAPI.sessions.__notifyUserInterruptCalls.push(sessionId);
      },
      __injectSettingsCalls: [],
      injectSettings: async function (input) {
        window.electronAPI.sessions.__injectSettingsCalls.push(input);
        return { ok: true, injected: true };
      },
    },

    usage: {
      // Call log for test assertions. Each entry is
      // { scope, period, drill, customWindow }. Reset between tests via:
      //   window.electronAPI.usage.__getDashboardStatsCalls.length = 0;
      __getDashboardStatsCalls: [],
      // Override the returned payload for a test: set to a function
      //   (scope, period, drill, customWindow) => UsageDashboardStats
      // or null to use the default fixture below.
      __dashboardStatsFixture: null,
      getDashboardStats: async function (scope, period, drill, customWindow) {
        window.electronAPI.usage.__getDashboardStatsCalls.push({ scope: scope, period: period, drill: drill || null, customWindow: customWindow || null });
        if (window.electronAPI.usage.__dashboardStatsFixture) {
          return window.electronAPI.usage.__dashboardStatsFixture(scope, period, drill || null, customWindow || null);
        }
        // Default fixture: a small dense payload so the dashboard renders
        // tiles, charts, and breakdowns without per-test setup.
        var hourMs = 60 * 60 * 1000;
        var dayMs = 24 * hourMs;
        var nowMs = Date.now();
        var bucketSizeMs = hourMs;
        var bucketCount = 6;
        var rangeStartMs = Math.floor(nowMs / bucketSizeMs) * bucketSizeMs - (bucketCount - 1) * bucketSizeMs;
        var tokenSeries = [];
        for (var i = 0; i < bucketCount; i++) {
          tokenSeries.push({
            bucketStartMs: rangeStartMs + i * bucketSizeMs,
            inputTokens: 1000 + i * 250,
            outputTokens: 400 + i * 100,
            cacheCreationTokens: 200,
            cacheReadTokens: 5000,
            allocatedCostUsd: 0.05 * (i + 1),
            turnCount: 3 + i,
          });
        }
        var costSeries = [];
        for (var d = 0; d < 3; d++) {
          var dayCost = 1.25 + d;
          var dayInput = 20000 + d * 5000;
          var dayOutput = 8000 + d * 2000;
          costSeries.push({
            bucketStartMs: rangeStartMs - (2 - d) * dayMs,
            costUsd: dayCost,
            inputTokens: dayInput,
            outputTokens: dayOutput,
            sessionCount: 2 + d,
            byModel: [
              { modelId: 'mock-model-large', costUsd: dayCost * 0.75, inputTokens: Math.floor(dayInput * 0.75), outputTokens: Math.floor(dayOutput * 0.75) },
              { modelId: 'mock-model-small', costUsd: dayCost * 0.25, inputTokens: Math.ceil(dayInput * 0.25), outputTokens: Math.ceil(dayOutput * 0.25) },
            ],
          });
        }
        // The Tokens view's by-model bars: the token series split by model, so
        // each bucket's slices sum to that bucket of tokenSeries, as the
        // service's turn-ledger fold does.
        var tokenModelSeries = tokenSeries.map(function (point) {
          var largeInput = Math.floor(point.inputTokens * 0.7);
          var largeOutput = Math.floor(point.outputTokens * 0.7);
          return {
            bucketStartMs: point.bucketStartMs,
            costUsd: 0,
            inputTokens: point.inputTokens,
            outputTokens: point.outputTokens,
            sessionCount: 0,
            byModel: [
              { modelId: 'mock-model-large', costUsd: 0, inputTokens: largeInput, outputTokens: largeOutput },
              { modelId: 'mock-model-small', costUsd: 0, inputTokens: point.inputTokens - largeInput, outputTokens: point.outputTokens - largeOutput },
            ],
          };
        });
        // Background calls: per-day rows, with the per-job and total figures
        // folded from them the way foldBackgroundUsage
        // (src/main/usage-stats/background-usage.ts) folds them, so the card and
        // the history table always agree. This file cannot import it: keep the
        // totals' fields in step with BackgroundCallTotals, as the demo
        // dataset's copy does. The terminal names ran on an agent
        // that reports no usage, which exercises the "not reported" state.
        var todayStartMs = new Date(new Date(nowMs).getFullYear(), new Date(nowMs).getMonth(), new Date(nowMs).getDate()).getTime();
        var yesterdayStartMs = new Date(new Date(nowMs).getFullYear(), new Date(nowMs).getMonth(), new Date(nowMs).getDate() - 1).getTime();
        function backgroundDay(dayStartMs, job, agent, modelId, calls, failedCalls, usage, durationMs) {
          return {
            dayStartMs: dayStartMs,
            job: job,
            models: [{ agent: agent, modelId: modelId, calls: calls }],
            calls: calls,
            failedCalls: failedCalls,
            reportedCalls: usage ? calls : 0,
            inputTokens: usage ? usage[0] : 0,
            cacheCreationInputTokens: usage ? usage[1] : 0,
            cacheReadInputTokens: usage ? usage[2] : 0,
            outputTokens: usage ? usage[3] : 0,
            costUsd: usage ? usage[4] : null,
            durationMs: durationMs,
          };
        }
        var backgroundDays = [
          backgroundDay(todayStartMs, 'condition_check', 'claude', 'claude-haiku-5-5', 12, 0, [25000, 1200, 12000, 540, 0.04], 22800),
          backgroundDay(todayStartMs, 'workflow_step', 'claude', 'claude-haiku-5-5', 4, 1, [8400, 400, 4000, 180, 0.01], 8400),
          backgroundDay(todayStartMs, 'task_summary', 'claude', 'claude-sonnet-5-5', 2, 0, [32000, 4000, 10000, 3000, 0.15], 28000),
          backgroundDay(todayStartMs, 'task_title', 'claude', 'claude-haiku-5-5', 3, 0, [2400, 3000, 18000, 48, 0.02], 7200),
          backgroundDay(todayStartMs, 'terminal_name', 'codex', null, 2, 0, null, 9200),
          backgroundDay(yesterdayStartMs, 'condition_check', 'claude', 'claude-haiku-5-5', 9, 0, [19000, 900, 9000, 400, 0.03], 17100),
        ];
        var backgroundJobs = ['condition_check', 'workflow_step', 'task_summary', 'task_title', 'terminal_name', 'git_draft'];
        function emptyBackgroundTotals() {
          return { calls: 0, failedCalls: 0, reportedCalls: 0, inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0, costUsd: null, durationMs: 0 };
        }
        function addBackgroundTotals(totals, row) {
          totals.calls += row.calls;
          totals.failedCalls += row.failedCalls;
          totals.reportedCalls += row.reportedCalls;
          totals.inputTokens += row.inputTokens;
          totals.cacheCreationInputTokens += row.cacheCreationInputTokens;
          totals.cacheReadInputTokens += row.cacheReadInputTokens;
          totals.outputTokens += row.outputTokens;
          if (row.costUsd !== null) totals.costUsd = (totals.costUsd || 0) + row.costUsd;
          totals.durationMs += row.durationMs;
        }
        var backgroundTotals = emptyBackgroundTotals();
        backgroundDays.forEach(function (row) { addBackgroundTotals(backgroundTotals, row); });
        var backgroundByJob = backgroundJobs.map(function (job) {
          var jobTotals = emptyBackgroundTotals();
          var models = [];
          backgroundDays.filter(function (row) { return row.job === job; }).forEach(function (row) {
            addBackgroundTotals(jobTotals, row);
            row.models.forEach(function (model) {
              var existing = models.find(function (candidate) { return candidate.agent === model.agent && candidate.modelId === model.modelId; });
              if (existing) existing.calls += model.calls;
              else models.push({ agent: model.agent, modelId: model.modelId, calls: model.calls });
            });
          });
          return Object.assign({ job: job, models: models }, jobTotals);
        });
        // Burn rates derived from THIS fixture's own totals and range, the way
        // the service computes them: one shared denominator, each numerator
        // the field its own tile renders. Hardcoded constants here used to
        // contradict the fixture's cost and tokens, so a UI test could not
        // check the property the tiles are supposed to have.
        var rangeHours = Math.max(nowMs - rangeStartMs, 60000) / 3600000;
        return {
          scope: scope,
          period: period,
          rangeStartMs: rangeStartMs,
          rangeEndMs: nowMs,
          bucketSizeMs: bucketSizeMs,
          costBucketSizeMs: dayMs,
          generatedAtMs: nowMs,
          kpis: {
            totalCostUsd: 12.34,
            costKnown: true,
            totalInputTokens: 150000,
            totalOutputTokens: 42000,
            totalTokens: 192000,
            sessionCount: 7,
            toolCallCount: 315,
            linesAdded: 1200,
            linesRemoved: 340,
            filesChanged: 58,
            compactionCount: 2,
            totalDurationMs: 4 * hourMs,
            activeMs: 90 * 60 * 1000,
            waitingMs: 30 * 60 * 1000,
            activeSessionsCovered: 6,
            turnInputTokens: 60000,
            turnOutputTokens: 20000,
            cacheCreationTokens: 30000,
            cacheReadTokens: 900000,
            subagentInputTokens: 180000,
            subagentOutputTokens: 45000,
            subagentCacheCreationTokens: 90000,
            subagentCacheReadTokens: 5200000,
            subagentTurnCount: 190,
            subagentCount: 8,
            subagentNestedCount: 2,
            burnRateTokensPerHour: (60000 + 20000) / rangeHours,
            burnRateUsdPerHour: 12.34 / rangeHours,
          },
          previousKpis: period === 'all' ? null : {
            totalCostUsd: 10.0,
            costKnown: true,
            totalInputTokens: 120000,
            totalOutputTokens: 36000,
            totalTokens: 156000,
            sessionCount: 6,
            toolCallCount: 280,
            linesAdded: 1000,
            linesRemoved: 300,
            filesChanged: 50,
            compactionCount: 1,
            totalDurationMs: 3 * hourMs,
            activeMs: 72 * 60 * 1000,
            waitingMs: 24 * 60 * 1000,
            activeSessionsCovered: 5,
            turnInputTokens: 50000,
            turnOutputTokens: 16000,
            cacheCreationTokens: 24000,
            cacheReadTokens: 700000,
            subagentInputTokens: 150000,
            subagentOutputTokens: 36000,
            subagentCacheCreationTokens: 72000,
            subagentCacheReadTokens: 4100000,
            subagentTurnCount: 160,
            subagentCount: 6,
            subagentNestedCount: 1,
            burnRateTokensPerHour: (50000 + 16000) / rangeHours,
            burnRateUsdPerHour: 10.0 / rangeHours,
          },
          tokenSeries: tokenSeries,
          costSeries: costSeries,
          tokenModelSeries: tokenModelSeries,
          background: { totals: backgroundTotals, byJob: backgroundByJob, byDay: backgroundDays },
          // Design agent sessions (#1453). Unlike background, they are sessions,
          // so their spend is already inside kpis and the breakdowns below: each
          // entry's cost sits within 'mock-model-large' and 'claude'.
          designAgents: {
            totals: { costUsd: 2.4, toolCallCount: 36, inputTokens: 18000, outputTokens: 6000, sessionCount: 2 },
            byModelEffort: [
              { agent: 'claude', modelId: 'mock-model-large', modelDisplayName: 'Mock Large', effort: 'high', costUsd: 1.9, toolCallCount: 28, inputTokens: 14000, outputTokens: 4600, sessionCount: 1 },
              { agent: 'claude', modelId: 'mock-model-large', modelDisplayName: 'Mock Large', effort: null, costUsd: 0.5, toolCallCount: 8, inputTokens: 4000, outputTokens: 1400, sessionCount: 1 },
            ],
          },
          // 'mock-model-legacy' has cost and no turn tokens, the shape of a
          // model whose sessions predate per-turn capture: it belongs in the
          // Cost view's breakdown and not in the Tokens view's.
          byModel: [
            { modelId: 'mock-model-large', modelDisplayName: 'Mock Large', inputTokens: 120000, outputTokens: 30000, costUsd: 8.0, sessionCount: 4 },
            { modelId: 'mock-model-small', modelDisplayName: 'Mock Small', inputTokens: 30000, outputTokens: 12000, costUsd: 2.34, sessionCount: 2 },
            { modelId: 'mock-model-legacy', modelDisplayName: 'Mock Legacy', inputTokens: 0, outputTokens: 0, costUsd: 2.0, sessionCount: 1 },
          ],
          byAgent: [
            { agent: 'claude', inputTokens: 130000, outputTokens: 36000, costUsd: 11.0, sessionCount: 6 },
            { agent: 'codex', inputTokens: 20000, outputTokens: 6000, costUsd: 1.34, sessionCount: 1 },
          ],
          // Cost and token order differ on purpose: 'low' is the smallest by
          // tokens but second by cost, so a breakdown list visibly re-ranks
          // when the Cost/Tokens toggle flips.
          byEffort: [
            { effort: 'high', inputTokens: 90000, outputTokens: 26000, costUsd: 8.0, sessionCount: 3 },
            { effort: null, inputTokens: 40000, outputTokens: 10000, costUsd: 1.34, sessionCount: 3 },
            { effort: 'low', inputTokens: 20000, outputTokens: 6000, costUsd: 3.0, sessionCount: 1 },
          ],
          // Subagent rollup carries no cost by design: the session's reported
          // cost already covers its whole subagent tree.
          bySubagentType: [
            { agentType: 'review-finder', inputTokens: 90000, outputTokens: 22000, cacheCreationTokens: 45000, cacheReadTokens: 3100000, turnCount: 96, subagentCount: 4, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
            { agentType: 'test-builder', inputTokens: 60000, outputTokens: 15000, cacheCreationTokens: 30000, cacheReadTokens: 1500000, turnCount: 62, subagentCount: 2, nestedTurnCount: 18, nestedSubagentCount: 1, maxSpawnDepth: 2 },
            { agentType: 'Explore', inputTokens: 30000, outputTokens: 8000, cacheCreationTokens: 15000, cacheReadTokens: 600000, turnCount: 32, subagentCount: 2, nestedTurnCount: 12, nestedSubagentCount: 1, maxSpawnDepth: 2 },
          ],
          // Both agents in byAgent above report subagent usage, so none is named.
          subagentBlindAgents: [],
          liveLedgerBaseline: { costUsd: 0 },
          earliestTurnMs: nowMs - 30 * dayMs,
          perProject: scope.kind === 'all'
            ? [
                { projectId: 'mock-project-1', projectName: 'Mock Project', inputTokens: 100000, outputTokens: 30000, cacheReadTokens: 400000, costUsd: 9.0, sessionCount: 5, toolCallCount: 220, linesAdded: 900, linesRemoved: 250, filesChanged: 47, totalDurationMs: 3 * hourMs, activeMs: 55 * 60 * 1000, waitingMs: 20 * 60 * 1000, activeSessionsCovered: 4, lastActiveMs: nowMs - hourMs, topAgent: 'claude' },
                { projectId: 'mock-project-2', projectName: 'Other Project', inputTokens: 50000, outputTokens: 12000, cacheReadTokens: 2500000, costUsd: 3.34, sessionCount: 2, toolCallCount: 95, linesAdded: 300, linesRemoved: 90, filesChanged: 12, totalDurationMs: hourMs, activeMs: 20 * 60 * 1000, waitingMs: 10 * 60 * 1000, activeSessionsCovered: 2, lastActiveMs: nowMs - 26 * hourMs, topAgent: 'codex' },
              ]
            : undefined,
        };
      },
    },

    dictation: {
      // Call logs for test assertions. Reset between tests by truncating length.
      __startCalls: [],
      // Test hook: after __holdStarts(), each `start` stays pending until
      // __releaseStart(index, dictationSessionId) resolves it with that id, the
      // window a slow engine start stretches to. Off by default.
      __holdStartsOn: false,
      __heldStarts: [],
      __holdStarts: function () { window.electronAPI.dictation.__holdStartsOn = true; },
      __releaseStart: function (index, dictationSessionId) {
        window.electronAPI.dictation.__heldStarts[index].resolve(dictationSessionId);
      },
      start: async function (options) {
        window.electronAPI.dictation.__startCalls.push(options);
        // Test hook: window.__mockDictationStartRefused, a boolean, answers the
        // refusal main gives while another window's dictation is still recording
        // or sending. Unset, every start is accepted.
        if (typeof window !== 'undefined' && window.__mockDictationStartRefused === true) {
          return { refused: 'other-window' };
        }
        if (window.electronAPI.dictation.__holdStartsOn) {
          var heldId = await new Promise(function (resolve) {
            window.electronAPI.dictation.__heldStarts.push({ resolve: resolve });
          });
          return { dictationSessionId: heldId, engineId: 'stub', modelId: null, needsDownload: false, sentenceCaseFinal: false };
        }
        // Test hook: window.__mockDictationSentenceCaseFinal, a boolean, is what
        // main reports when the live model writes all caps and the committed text
        // is its own (the Zipformer with no refinement). The hook recases a final
        // only when this is true. Unset, it is false, as before.
        var sentenceCaseFinal = typeof window !== 'undefined' && window.__mockDictationSentenceCaseFinal === true;
        return { dictationSessionId: 'mock-dictation-1', engineId: 'stub', modelId: null, needsDownload: false, sentenceCaseFinal: sentenceCaseFinal };
      },
      __stopCalls: [],
      // Test hook: hold `stop` open, the window a cold refinement model stretches
      // to seconds. A press in that window has to be refused.
      __stopGate: null,
      __blockStop: function () {
        var release = function () {};
        window.electronAPI.dictation.__stopGate = new Promise(function (resolve) { release = resolve; });
        window.electronAPI.dictation.__releaseStop = function () {
          release();
          window.electronAPI.dictation.__stopGate = null;
        };
      },
      __releaseStop: function () {},
      stop: async function (dictationSessionId, expectedFrames) {
        window.electronAPI.dictation.__stopCalls.push({ dictationSessionId, expectedFrames });
        var stopGate = window.electronAPI.dictation.__stopGate;
        if (stopGate) await stopGate;
        // Test hook: window.__mockDictationStopError, a string, makes stop()
        // reject with an Error carrying that message - so a spec can exercise
        // useDictation's finalizeOnRelease() catch branch (a real engine fault
        // decoding the utterance) without a real crash.
        if (typeof window !== 'undefined' && window.__mockDictationStopError) {
          throw new Error(window.__mockDictationStopError);
        }
        // Test hook: window.__mockDictationStopText, a string, is the transcript
        // stop() resolves with, so a spec can feed the hook a final in the shape a
        // given model writes (all caps, an acronym) and read back what is typed.
        // Unset, the stock sentence below is returned, as before.
        if (typeof window !== 'undefined' && typeof window.__mockDictationStopText === 'string') {
          return window.__mockDictationStopText;
        }
        return 'This is a test of dictation.';
      },
      __cancelCalls: [],
      cancel: async function (dictationSessionId) {
        window.electronAPI.dictation.__cancelCalls.push(dictationSessionId);
      },
      // Each entry is { sessionId, text }.
      __commits: [],
      commit: async function (sessionId, text) {
        window.electronAPI.dictation.__commits.push({ sessionId: sessionId, text: text });
        return true;
      },
      // Each entry is { sessionId, text, eraseCount }.
      __submits: [],
      // Test hook: hold `submit` open so a spec can observe the window during
      // which an auto-submit paste is still landing. Real submits are NOT
      // instant - `terminal-submit.ts` waits for the TUI to settle rather than
      // sleeping a fixed amount, so on a loaded machine this window has been
      // measured past two seconds. A mock that always resolves immediately
      // cannot see any of the behaviour that depends on it.
      __submitGate: null,
      __blockSubmit: function () {
        var release = function () {};
        window.electronAPI.dictation.__submitGate = new Promise(function (resolve) { release = resolve; });
        window.electronAPI.dictation.__releaseSubmit = function () {
          release();
          window.electronAPI.dictation.__submitGate = null;
        };
      },
      __releaseSubmit: function () {},
      submit: async function (sessionId, text, eraseCount) {
        window.electronAPI.dictation.__submits.push({ sessionId: sessionId, text: text, eraseCount: eraseCount });
        var gate = window.electronAPI.dictation.__submitGate;
        if (gate) await gate;
        return true;
      },
      getInfo: async function () {
        // Test hook: window.__mockDictationInfoOverrides merges over the
        // defaults (e.g. { workerUnavailable: true, workerError: '...' } to
        // exercise DictationTab's worker-crashed banner), matching the
        // probePath() override idiom above.
        var overrides = (typeof window !== 'undefined' && window.__mockDictationInfoOverrides) || {};
        var defaults = {
          hardware: { cpuModel: 'Mock CPU', cpuCores: 8, totalRamGb: 16, hasAvx2: true, gpu: 'none', gpuDescription: 'Integrated', platform: 'linux', arch: 'x64' },
          tier: 'accurate-base',
          selectedEngineId: 'stub',
          engines: [{ id: 'stub', displayName: 'Stub (test)', streaming: true, punctuation: true, license: 'none', requiresModelDownload: false }],
          installedModels: [],
          selectedModelId: null,
          selectedModelSizeMb: null,
          availableModels: [],
          liveModels: [],
          finalModels: [],
          selectedLiveModelId: null,
          selectedFinalModelId: null,
          workerUnavailable: false,
        };
        return Object.assign({}, defaults, overrides);
      },
      // Push-event subscribers. Tests drive these via window.__emitDictationPartial
      // (dictationSessionId, text) and window.__emitDictationFinal(...).
      onPartial: function (callback) {
        if (!window.__mockDictationPartialListeners) window.__mockDictationPartialListeners = [];
        window.__mockDictationPartialListeners.push(callback);
        if (!window.__emitDictationPartial) {
          window.__emitDictationPartial = function (dictationSessionId, text) {
            var listeners = (window.__mockDictationPartialListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](dictationSessionId, text); }
          };
        }
        return function () {
          var listeners = window.__mockDictationPartialListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      onFinal: function (callback) {
        if (!window.__mockDictationFinalListeners) window.__mockDictationFinalListeners = [];
        window.__mockDictationFinalListeners.push(callback);
        if (!window.__emitDictationFinal) {
          window.__emitDictationFinal = function (dictationSessionId, text) {
            var listeners = (window.__mockDictationFinalListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](dictationSessionId, text); }
          };
        }
        return function () {
          var listeners = window.__mockDictationFinalListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      // Count of streamed PCM frames (tests assert audio is flowing).
      __audioChunkCount: 0,
      sendAudioChunk: function () {
        window.electronAPI.dictation.__audioChunkCount += 1;
      },
      __requestMicCalls: 0,
      requestMic: async function () {
        window.electronAPI.dictation.__requestMicCalls += 1;
        return 'granted';
      },
      onModelProgress: function (callback) {
        if (!window.__mockDictationModelProgressListeners) window.__mockDictationModelProgressListeners = [];
        window.__mockDictationModelProgressListeners.push(callback);
        if (!window.__emitDictationModelProgress) {
          window.__emitDictationModelProgress = function (progress) {
            var listeners = (window.__mockDictationModelProgressListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](progress); }
          };
        }
        return function () {
          var listeners = window.__mockDictationModelProgressListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      __downloadModelCalls: [],
      downloadModel: async function (config) {
        window.electronAPI.dictation.__downloadModelCalls.push(config);
      },
      __liveWriteCalls: [],
      liveWrite: function (sessionId, payload) {
        window.electronAPI.dictation.__liveWriteCalls.push({ sessionId: sessionId, payload: payload });
      },
      __prewarmCalls: [],
      prewarm: function (config) {
        window.electronAPI.dictation.__prewarmCalls.push(config);
      },
      __holdTraces: [],
      holdTrace: function (trace) {
        window.electronAPI.dictation.__holdTraces.push(trace);
      },
      // Main's OS window blur. Tests drive it with window.__emitDictationWindowBlur().
      onWindowBlur: function (callback) {
        if (!window.__mockDictationWindowBlurListeners) window.__mockDictationWindowBlurListeners = [];
        window.__mockDictationWindowBlurListeners.push(callback);
        if (!window.__emitDictationWindowBlur) {
          window.__emitDictationWindowBlur = function () {
            var listeners = (window.__mockDictationWindowBlurListeners || []).slice();
            for (var listenerIndex = 0; listenerIndex < listeners.length; listenerIndex++) { listeners[listenerIndex](); }
          };
        }
        return function () {
          var listeners = window.__mockDictationWindowBlurListeners || [];
          var callbackIndex = listeners.indexOf(callback);
          if (callbackIndex >= 0) listeners.splice(callbackIndex, 1);
        };
      },
    },

    config: {
      get: async function (projectId) {
        // Off by default. A spec of a per-project read seeds
        // window.__mockStopScriptByProject = { [projectId]: 'script' } and gets that
        // project's Stop script back for that id only, over the config below.
        if (projectId && window.__mockStopScriptByProject && projectId in window.__mockStopScriptByProject) {
          var seededGit = Object.assign({}, config.git, { stopScript: window.__mockStopScriptByProject[projectId] });
          return Object.assign({}, config, { git: seededGit });
        }
        // Another project's effective config (a workflow's planned task on its
        // board), as main answers config:get with a projectId: global merged
        // with that project's overrides. Outside the graphics-acceleration
        // counters below, which track the open project's reads.
        if (projectId && projectId !== currentProjectId) {
          var otherProject = projects.find(function (p) { return p.id === projectId; });
          if (!otherProject) throw new Error('Unknown project');
          return projectConfigs[otherProject.path] ? deepMerge(config, projectConfigs[otherProject.path]) : config;
        }
        // Return effective config: global merged with current project's overrides
        var currentProject = projects.find(function (p) { return p.id === currentProjectId; });
        graphicsAccelerationGetCallCount++;
        var effective = (currentProject && projectConfigs[currentProject.path])
          ? deepMerge(config, projectConfigs[currentProject.path])
          : config;
        return withStaleGraphicsAccelerationOverride(effective, graphicsAccelerationGetCallCount);
      },
      getGlobal: async function () {
        graphicsAccelerationGetGlobalCallCount++;
        return withStaleGraphicsAccelerationOverride(config, graphicsAccelerationGetGlobalCallCount);
      },
      set: async function (partial) {
        rejectConfigSetIfConfigured();
        config = deepMerge(config, partial);
        // hotkeyOverrides is a dictionary-style map (CONFIG_DICTIONARY_PATHS in
        // config-manager.ts): the real save REPLACES it wholesale so a deleted
        // key (reset) actually disappears. deepMerge above would instead merge it
        // key-by-key, so mirror the replace semantics here.
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'hotkeyOverrides')) {
          config.hotkeyOverrides = Object.assign({}, partial.hotkeyOverrides);
        }
        // workspaceByProject is likewise a dictionary-style map (CONFIG_DICTIONARY_PATHS):
        // the real save REPLACES the per-project map wholesale so a changed tile tree
        // never deep-merges into the old one. Mirror the replace semantics here.
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'workspaceByProject')) {
          config.workspaceByProject = Object.assign({}, partial.workspaceByProject);
        }
        // commandTerminalWorkspace is a renderer-authoritative blob (CONFIG_DICTIONARY_PATHS):
        // the real save REPLACES it wholesale so a removed window / null reset takes effect.
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'commandTerminalWorkspace')) {
          config.commandTerminalWorkspace = partial.commandTerminalWorkspace;
        }
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'commandTerminalPanel')) {
          config.commandTerminalPanel = partial.commandTerminalPanel;
        }
        // The panel's places per grid shape: written whole, so a shape the renderer dropped goes.
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'commandTerminalPanelByShape')) {
          config.commandTerminalPanelByShape = Object.assign({}, partial.commandTerminalPanelByShape);
        }
        // monitorWorkspace is the same kind of blob, for the Agent Monitor's detail layer.
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'monitorWorkspace')) {
          config.monitorWorkspace = partial.monitorWorkspace;
        }
        // terminal.colors is a nested dictionary-style map (CONFIG_DICTIONARY_PATHS:
        // 'terminal.colors'): the real save REPLACES it wholesale so resetting a
        // single color slot (deleting its key) actually takes effect.
        if (partial && partial.terminal && Object.prototype.hasOwnProperty.call(partial.terminal, 'colors')) {
          config.terminal.colors = Object.assign({}, partial.terminal.colors);
        }
        // Main's CONFIG_SET pushes accounts:changed once a save carrying agent.accounts has landed.
        if (partial && partial.agent && partial.agent.accounts && window.__mockAccountsConfigSaved) {
          window.__mockAccountsConfigSaved();
        }
        return configSetResult();
      },
      // Synchronous sibling of set() for the quit/unload flush. Mirrors the real
      // configManager.save dictionary-path replace semantics (hotkeyOverrides + workspaceByProject + commandTerminalWorkspace + terminal.colors).
      setSync: function (partial) {
        config = deepMerge(config, partial);
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'hotkeyOverrides')) {
          config.hotkeyOverrides = Object.assign({}, partial.hotkeyOverrides);
        }
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'workspaceByProject')) {
          config.workspaceByProject = Object.assign({}, partial.workspaceByProject);
        }
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'commandTerminalWorkspace')) {
          config.commandTerminalWorkspace = partial.commandTerminalWorkspace;
        }
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'commandTerminalPanel')) {
          config.commandTerminalPanel = partial.commandTerminalPanel;
        }
        // The panel's places per grid shape: written whole, so a shape the renderer dropped goes.
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'commandTerminalPanelByShape')) {
          config.commandTerminalPanelByShape = Object.assign({}, partial.commandTerminalPanelByShape);
        }
        if (partial && Object.prototype.hasOwnProperty.call(partial, 'monitorWorkspace')) {
          config.monitorWorkspace = partial.monitorWorkspace;
        }
        if (partial && partial.terminal && Object.prototype.hasOwnProperty.call(partial.terminal, 'colors')) {
          config.terminal.colors = Object.assign({}, partial.terminal.colors);
        }
      },
      getProjectOverrides: async function () {
        var currentProject = projects.find(function (p) { return p.id === currentProjectId; });
        if (currentProject && projectConfigs[currentProject.path]) {
          return projectConfigs[currentProject.path];
        }
        return null;
      },
      setProjectOverrides: async function (overrides) {
        rejectConfigSetIfConfigured();
        var currentProject = projects.find(function (p) { return p.id === currentProjectId; });
        if (currentProject) {
          projectConfigs[currentProject.path] = overrides;
        }
        return configSetResult();
      },
      getProjectOverridesByPath: async function (projectPath) {
        return projectConfigs[projectPath] || null;
      },
      setProjectOverridesByPath: async function (projectPath, overrides) {
        rejectConfigSetIfConfigured();
        var result = configSetResult();
        if (result.persisted) projectConfigs[projectPath] = overrides;
        var activeProject = projects.find(function (project) { return project.id === currentProjectId; });
        if (activeProject && activeProject.path === projectPath) window.__mockEmitConfigChanged();
        return result;
      },
      syncDefaultToProjects: async function () {
        return 0;
      },
      onChanged: function (callback) {
        mockConfigChangedListeners.push(callback);
        return function () {
          const index = mockConfigChangedListeners.indexOf(callback);
          if (index >= 0) mockConfigChangedListeners.splice(index, 1);
        };
      },
      onWriteFailed: function (callback) {
        // Tests fire this via window.__mockFireConfigWriteFailed(message).
        if (!window.__mockConfigWriteFailedListeners) window.__mockConfigWriteFailedListeners = [];
        window.__mockConfigWriteFailedListeners.push(callback);
        if (!window.__mockFireConfigWriteFailed) {
          window.__mockFireConfigWriteFailed = function (message) {
            var listeners = (window.__mockConfigWriteFailedListeners || []).slice();
            listeners.forEach(function (listener) { listener(message); });
          };
        }
        // A REAL unsubscribe, for the same reason onSpawnBlocked returns one.
        return function () {
          var listeners = window.__mockConfigWriteFailedListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
    },

    // Agent accounts (Settings > Accounts). One Claude card with the one login a fresh install
    // has, unless a test or a scene seeds window.__mockAccountCards (the same card shape, with
    // each usage window's reset given as `resetsInSeconds` from now, so a seed never goes stale).
    // Calls are recorded in window.__mockAccountCalls. A sign-in stays open until a test ends it
    // with window.__mockFinishAccountLogin({ email, plan }) or the dialog cancels it.
    accounts: (function () {
      var listeners = { changed: [], loginOutput: [], loginEnded: [], switched: [], allFull: [], following: [] };
      var state = null;
      var nextLogin = 1;
      var openLogin = null;
      function record(name, args) {
        if (!window.__mockAccountCalls) window.__mockAccountCalls = [];
        window.__mockAccountCalls.push({ name: name, args: args });
      }
      function fire(kind) {
        var args = Array.prototype.slice.call(arguments, 1);
        listeners[kind].slice().forEach(function (listener) { listener.apply(null, args); });
      }
      // config.set calls this when it saves agent.accounts, as main's CONFIG_SET pushes
      // accounts:changed so the tab lists again after an Order change.
      if (typeof window !== 'undefined') window.__mockAccountsConfigSaved = function () { fire('changed'); };
      function subscribe(kind, callback) {
        listeners[kind].push(callback);
        return function () {
          var index = listeners[kind].indexOf(callback);
          if (index !== -1) listeners[kind].splice(index, 1);
        };
      }
      function nowSeconds() { return Math.floor(Date.now() / 1000); }
      // Claude's declared windows (src/main/agent/adapters/claude/status-parser.ts RATE_LIMIT_WINDOWS).
      var CLAUDE_USAGE_WINDOWS = [
        { id: 'five-hour', label: '5h session', iconKind: 'session', windowDurationSeconds: 5 * 3600 },
        { id: 'seven-day', label: '7d weekly', iconKind: 'period', windowDurationSeconds: 7 * 86400 },
      ];
      function usageWindow(seed) {
        return {
          id: seed.id,
          label: seed.label,
          iconKind: seed.iconKind,
          usedPercentage: seed.usedPercentage,
          resetsAt: seed.resetsAt !== undefined ? seed.resetsAt : nowSeconds() + (seed.resetsInSeconds || 0),
          windowDurationSeconds: seed.windowDurationSeconds,
        };
      }
      function account(seed, agent, index) {
        return {
          id: seed.id,
          agent: agent,
          kind: seed.kind || (index === 0 ? 'default' : 'folder'),
          folderPath: seed.folderPath || null,
          keyFilePath: seed.keyFilePath || null,
          keyNames: seed.keyNames || [],
          email: seed.email === undefined ? null : seed.email,
          orgId: seed.orgId === undefined ? null : seed.orgId,
          plan: seed.plan === undefined ? null : seed.plan,
          status: seed.refusedAt && (seed.status || 'ok') === 'ok' ? 'no-subscription' : (seed.status || 'ok'),
          position: index + 1,
          historyPrivate: !!seed.historyPrivate,
          lastUsage: seed.lastUsage ? seed.lastUsage.map(usageWindow) : null,
          lastUsageAt: seed.lastUsage ? new Date().toISOString() : null,
          // The declared windows the plan does not have (a Claude plan with no 5h limit).
          absentWindowIds: seed.absentWindowIds || [],
          // A refusal mark (task #1278): a seed's `refusedAt` reads the account no-subscription, as main's repository does.
          refusedAt: seed.refusedAt || null,
          refusalText: seed.refusalText || null,
          createdAt: '2026-01-01T00:00:00.000Z',
        };
      }
      function defaultSeed() {
        return [{
          agent: 'claude',
          kind: 'folder',
          accounts: [{
            id: 'account-claude-1',
            email: 'dev@example.com',
            plan: 'Max',
            lastUsage: [
              { id: 'five-hour', label: '5h session', iconKind: 'session', usedPercentage: 18, resetsInSeconds: 2 * 3600 + 600, windowDurationSeconds: 5 * 3600 },
              { id: 'seven-day', label: '7d weekly', iconKind: 'period', usedPercentage: 42, resetsInSeconds: 3 * 86400, windowDurationSeconds: 7 * 86400 },
            ],
          }],
        }];
      }
      function cards() {
        if (!state) {
          state = (window.__mockAccountCards || defaultSeed()).map(function (card) {
            return {
              agent: card.agent,
              kind: card.kind === undefined ? 'folder' : card.kind,
              accounts: card.accounts.map(function (seed, index) { return account(seed, card.agent, index); }),
              reportsUsage: card.reportsUsage !== false,
              // The windows the agent always has. A Claude card gets Claude's two unless a seed
              // says otherwise, as main's adapter declares them.
              // A copy per card, so a test that edits one card's list leaves the others alone.
              usageWindows: (card.usageWindows !== undefined
                ? card.usageWindows
                : (card.agent === 'claude' ? CLAUDE_USAGE_WINDOWS : [])).map(function (shape) { return Object.assign({}, shape); }),
              signInIsInteractive: !!card.signInIsInteractive,
              switchMovesSessions: card.switchMovesSessions !== false,
              overrides: card.overrides || [],
              unsupportedTarget: !!card.unsupportedTarget,
            };
          });
        }
        return state;
      }
      function hasRoom(entry) {
        if (entry.status !== 'ok') return false;
        return !(entry.lastUsage || []).some(function (limitWindow) {
          // Live as main reads it: a window with no reset time never expires by the clock.
          var live = limitWindow.resetsAt <= 0 || limitWindow.resetsAt > nowSeconds();
          return live && limitWindow.usedPercentage >= 100;
        });
      }
      function snapshot() {
        return cards().map(function (card) {
          var accounts = card.accounts.map(function (entry, index) { return Object.assign({}, entry, { position: index + 1 }); });
          var active = accounts.filter(hasRoom)[0];
          return Object.assign({}, card, { accounts: accounts, activeAccountId: active ? active.id : null });
        });
      }
      // The own login each card's Remove hid (task 1347), by card, so a reseeded card starts with none.
      var hiddenOwnLogins = new WeakMap();
      function cardOf(accountId) {
        return cards().filter(function (card) {
          return card.accounts.some(function (entry) { return entry.id === accountId; });
        })[0];
      }
      function endLogin(ended) {
        if (!openLogin) return;
        var loginId = openLogin.loginId;
        openLogin = null;
        fire('loginEnded', Object.assign({ loginId: loginId, account: null, duplicateOf: null, cancelled: false }, ended));
        fire('changed');
      }
      // Ends the open sign-in as the CLI would: the account is added, or named as a duplicate.
      window.__mockFinishAccountLogin = function (identity) {
        if (!openLogin) return;
        var card = cards().filter(function (candidate) { return candidate.agent === openLogin.agent; })[0];
        if (!identity || !identity.email) { endLogin({}); return; }
        // One login is an email and, when both report one, an organization, as main's `sameLogin`.
        var identityOrg = identity.orgId || null;
        var duplicate = card.accounts.filter(function (entry) {
          return entry.email === identity.email && entry.id !== openLogin.accountId
            && (!entry.orgId || !identityOrg || entry.orgId === identityOrg);
        })[0];
        if (duplicate) { endLogin({ duplicateOf: duplicate }); return; }
        var existing = card.accounts.filter(function (entry) { return entry.id === openLogin.accountId; })[0];
        var signedIn = existing || account({ id: openLogin.accountId, kind: 'folder' }, card.agent, card.accounts.length);
        signedIn.email = identity.email;
        signedIn.orgId = identityOrg;
        signedIn.plan = identity.plan || null;
        signedIn.status = 'ok';
        if (!existing) card.accounts.push(signedIn);
        endLogin({ account: signedIn });
      };
      // Sends terminal output to the open sign-in's dialog.
      window.__mockAccountLoginOutput = function (data) {
        if (openLogin) fire('loginOutput', openLogin.loginId, data);
      };
      // Main's first answer after a launch, before its CLI check lands (task #1202). A test sets
      // window.__mockAccountsUnchecked to answer as a first launch with nothing saved, then calls
      // window.__mockFinishAccountsCheck() to land the check, as main's push does.
      // A test that also sets window.__mockAccountsUncheckedCards answers as a later launch instead:
      // main has saved cards from the last checked list, so the unchecked answer carries the seeded
      // cards (with their saved rows and unsupportedTarget) and only `checked` is false.
      // Read at each list, since a test's init script runs after this mock is built.
      // A test that sets window.__mockHoldAccountUsage keeps each usage read running until it calls
      // window.__mockReleaseAccountUsage().
      var checkFinished = false;
      var heldUsageReads = [];
      if (typeof window !== 'undefined') {
        window.__mockFinishAccountsCheck = function () {
          checkFinished = true;
          fire('changed');
        };
        window.__mockReleaseAccountUsage = function () {
          window.__mockHoldAccountUsage = false;
          heldUsageReads.splice(0).forEach(function (release) { release(); });
        };
      }
      return {
        list: async function () {
          var checked = checkFinished || !window.__mockAccountsUnchecked;
          // The names removed accounts had, by id (task #1248): a test seeds them as window.__mockRemovedAccountNames.
          var removedNames = Object.assign({}, window.__mockRemovedAccountNames || {});
          if (checked) return { cards: snapshot(), checked: true, removedNames: removedNames };
          return { cards: window.__mockAccountsUncheckedCards ? snapshot() : [], checked: false, removedNames: removedNames };
        },
        startLogin: async function (request) {
          record('startLogin', [request]);
          // A test that sets window.__mockHoldAccountLoginStart keeps main "starting" the sign-in (as
          // while it looks for the CLI) until it calls window.__mockReleaseAccountLoginStart().
          if (window.__mockHoldAccountLoginStart) {
            await new Promise(function (resolve) { window.__mockReleaseAccountLoginStart = resolve; });
          }
          if (window.__mockAccountLoginFails) return { ok: false, reason: 'failed' };
          var agent = request.agent || (cardOf(request.accountId) || {}).agent;
          // As main answers for an agent with no accounts: there is no card to add the account to.
          var hasCard = cards().some(function (candidate) { return candidate.agent === agent; });
          if (!agent || !hasCard) return { ok: false, reason: 'unsupported' };
          openLogin = { loginId: 'login-' + nextLogin, accountId: request.accountId || 'account-' + agent + '-new-' + nextLogin, agent: agent };
          nextLogin += 1;
          return { ok: true, loginId: openLogin.loginId, accountId: openLogin.accountId };
        },
        loginBacklog: async function () {
          return window.__mockAccountLoginBacklog || 'Opening your browser to sign in...\r\n';
        },
        loginInput: function (loginId, data) { record('loginInput', [loginId, data]); },
        loginResize: function () {},
        cancelLogin: async function (loginId) {
          record('cancelLogin', [loginId]);
          endLogin({ cancelled: true });
        },
        onLoginOutput: function (callback) { return subscribe('loginOutput', callback); },
        onLoginEnded: function (callback) { return subscribe('loginEnded', callback); },
        addKeyFile: async function (agent) {
          record('addKeyFile', [agent]);
          return window.__mockAccountKeyFileResult || null;
        },
        remove: async function (accountId) {
          record('remove', [accountId]);
          var card = cardOf(accountId);
          if (!card) return false;
          var removed = card.accounts.filter(function (entry) { return entry.id === accountId; })[0];
          var rest = card.accounts.filter(function (entry) { return entry.id !== accountId; });
          // Mirrors AccountService.remove (task 1347): the agent's own login is hidden, never
          // deleted, and only while another account is listed. A removal that leaves no listed
          // account lists the hidden own login again.
          if (removed.kind === 'default') {
            if (rest.length === 0) return false;
            hiddenOwnLogins.set(card, removed);
          } else if (rest.length === 0 && hiddenOwnLogins.has(card)) {
            rest = [hiddenOwnLogins.get(card)];
            hiddenOwnLogins.delete(card);
          }
          card.accounts = rest;
          fire('changed');
          return true;
        },
        reorder: async function (agent, orderedIds) {
          record('reorder', [agent, orderedIds]);
          var card = cards().filter(function (candidate) { return candidate.agent === agent; })[0];
          if (!card) return;
          card.accounts = orderedIds
            .map(function (id) { return card.accounts.filter(function (entry) { return entry.id === id; })[0]; })
            .filter(Boolean)
            .concat(card.accounts.filter(function (entry) { return orderedIds.indexOf(entry.id) === -1; }));
          fire('changed');
        },
        switchTo: async function (accountId) {
          record('switchTo', [accountId]);
          var card = cardOf(accountId);
          if (!card) return { ok: false, agent: null, accountName: null, moved: 0, pending: 0, failed: 0 };
          var moved = card.accounts.filter(function (entry) { return entry.id === accountId; })[0];
          // Main refuses an account that cannot run or is at its limit (task #1247).
          if (!hasRoom(moved)) return { ok: false, agent: null, accountName: null, moved: 0, pending: 0, failed: 0 };
          card.accounts = [moved].concat(card.accounts.filter(function (entry) { return entry.id !== accountId; }));
          fire('changed');
          // Main answers once each running session was looked at once. A test names how that
          // went with window.__mockAccountSwitchOutcome = { moved, pending, failed }.
          var outcome = window.__mockAccountSwitchOutcome || { moved: 0, pending: 0, failed: 0 };
          return { ok: true, agent: card.agent, accountName: moved.email || null, moved: outcome.moved, pending: outcome.pending || 0, failed: outcome.failed };
        },
        refreshUsage: function () {
          record('refreshUsage', []);
          if (!window.__mockHoldAccountUsage) return Promise.resolve();
          return new Promise(function (resolve) { heldUsageReads.push(resolve); });
        },
        // Try again on an account with no subscription (task #1278). Main runs one check turn. The
        // answer is window.__mockAccountPlanCheck ('refused' by default, or 'answered', which clears
        // the account's mark as main does). A test that sets window.__mockHoldAccountPlanCheck keeps
        // the check running until it calls window.__mockReleaseAccountPlanCheck(). A test that sets
        // window.__mockRejectAccountPlanCheck makes the call reject instead.
        checkPlan: async function (accountId) {
          record('checkPlan', [accountId]);
          // A check main could not run: the IPC rejects, as main's handler does on a defect.
          if (window.__mockRejectAccountPlanCheck) throw new Error('The check could not run.');
          if (window.__mockHoldAccountPlanCheck) {
            await new Promise(function (resolve) { window.__mockReleaseAccountPlanCheck = resolve; });
          }
          var card = cardOf(accountId);
          var entry = card ? card.accounts.filter(function (candidate) { return candidate.id === accountId; })[0] : null;
          if (!entry) return { outcome: 'refused', agent: null, accountName: null };
          var outcome = window.__mockAccountPlanCheck || 'refused';
          if (outcome === 'answered') {
            entry.refusedAt = null;
            entry.refusalText = null;
            entry.status = 'ok';
            fire('changed');
          }
          return { outcome: outcome, agent: card.agent, accountName: entry.email || null };
        },
        onChanged: function (callback) { return subscribe('changed', callback); },
        // Main pushes these only when a session reaches its usage limit, so the mock never does
        // on its own. Tests push one via window.__mockFireAccountSwitched(payload) or
        // window.__mockFireAccountsAllFull(payload).
        onSwitched: function (callback) {
          window.__mockFireAccountSwitched = function (payload) { fire('switched', payload); };
          return subscribe('switched', callback);
        },
        onAllFull: function (callback) {
          window.__mockFireAccountsAllFull = function (payload) { fire('allFull', payload); };
          return subscribe('allFull', callback);
        },
        // Main pushes this when Automatic order puts another account first and running sessions
        // move to it. Tests push one via window.__mockFireAccountsFollowing(payload).
        onFollowing: function (callback) {
          window.__mockFireAccountsFollowing = function (payload) { fire('following', payload); };
          return subscribe('following', callback);
        },
      };
    })(),

    leftoverProcesses: {
      onReport: function (callback) {
        // Tests push a report via window.__mockFireLeftoverReport(report).
        if (!window.__mockLeftoverReportListeners) window.__mockLeftoverReportListeners = [];
        window.__mockLeftoverReportListeners.push(callback);
        if (!window.__mockFireLeftoverReport) {
          window.__mockFireLeftoverReport = function (report) {
            var listeners = (window.__mockLeftoverReportListeners || []).slice();
            listeners.forEach(function (listener) { listener(report); });
          };
        }
        return function () {
          var listeners = window.__mockLeftoverReportListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      // Answers 'stopped' unless a test sets window.__mockLeftoverStopOutcomes =
      // { '<process id>': 'failed' | 'ended' }. Every call is recorded in
      // window.__mockLeftoverStopCalls. A test may hold every answer open by setting
      // window.__mockLeftoverStopGate to a promise, so the row's Stopping state can
      // be observed before it settles; unset (the default, and always in the web
      // demo) the answer comes at once and nothing here awaits.
      stop: async function (processId) {
        if (!window.__mockLeftoverStopCalls) window.__mockLeftoverStopCalls = [];
        window.__mockLeftoverStopCalls.push(processId);
        if (window.__mockLeftoverStopGate) await window.__mockLeftoverStopGate;
        var outcomes = window.__mockLeftoverStopOutcomes || {};
        return outcomes[processId] || 'stopped';
      },
      // Main pushes this only for a Stop it stopped waiting for, so the mock never
      // does on its own. Tests push one via
      // window.__mockFireLeftoverStopSettled({ processId, outcome }).
      onStopSettled: function (callback) {
        if (!window.__mockLeftoverStopSettledListeners) window.__mockLeftoverStopSettledListeners = [];
        window.__mockLeftoverStopSettledListeners.push(callback);
        if (!window.__mockFireLeftoverStopSettled) {
          window.__mockFireLeftoverStopSettled = function (settled) {
            var listeners = (window.__mockLeftoverStopSettledListeners || []).slice();
            listeners.forEach(function (listener) { listener(settled); });
          };
        }
        return function () {
          var listeners = window.__mockLeftoverStopSettledListeners || [];
          var index = listeners.indexOf(callback);
          if (index !== -1) listeners.splice(index, 1);
        };
      },
      // The recheck. Nothing has ended unless a test lists ids in
      // window.__mockLeftoverEndedIds; every call's ids are recorded in
      // window.__mockLeftoverCheckCalls, so a test can see what was asked and when.
      // A test may hold every answer open by setting window.__mockLeftoverCheckGate
      // to a promise, so a check can be observed while it is still in flight; the
      // call is recorded BEFORE the wait. Unset (the default, and always in the web
      // demo) the answer comes at once and nothing here awaits.
      check: async function (processIds) {
        if (!window.__mockLeftoverCheckCalls) window.__mockLeftoverCheckCalls = [];
        window.__mockLeftoverCheckCalls.push(processIds.slice());
        if (window.__mockLeftoverCheckGate) await window.__mockLeftoverCheckGate;
        var ended = window.__mockLeftoverEndedIds || [];
        return processIds.filter(function (processId) { return ended.indexOf(processId) !== -1; });
      },
    },

    keybindings: {
      // Default: every probed combo is free. Tests can override the verdict by
      // setting window.__mockProbeGlobal = { 'Mod+Shift+S': 'taken', ... }.
      probeGlobal: async function (combos) {
        var overrides = (typeof window !== 'undefined' && window.__mockProbeGlobal) || {};
        var result = {};
        (combos || []).forEach(function (combo) {
          result[combo] = overrides[combo] || 'available';
        });
        return result;
      },
    },

    agent: {
      listCommands: async function (/* cwd */) {
        return [
          { name: 'code-review', displayName: '/code-review', description: 'Review code for quality and conventions', argumentHint: '', source: 'command' },
          { name: 'test', displayName: '/test', description: 'Run tests and audit coverage', argumentHint: '', source: 'command' },
          { name: 'ci:build', displayName: '/ci:build', description: 'Run CI build pipeline', argumentHint: '[fast|full]', source: 'command' },
        ];
      },
      summarize: async function (input) {
        // Deterministic stub for UI tests: return a canned title derived from
        // the first 40 chars of the prompt. Tests can override by setting
        // window.__mockAgentSummarize = (input) => ({ ok: true, title: '...' }).
        if (typeof window !== 'undefined' && typeof window.__mockAgentSummarize === 'function') {
          return window.__mockAgentSummarize(input);
        }
        var trimmed = (input && input.prompt ? String(input.prompt) : '').trim();
        if (!trimmed) return { ok: false, reason: 'empty prompt' };
        var snippet = trimmed.slice(0, 40).replace(/\s+/g, ' ');
        return { ok: true, title: 'Mock Title: ' + snippet };
      },
    },

    agents: {
      // forceRefresh and projectPath are accepted to match the real API surface but
      // ignored: the mock returns the same fixture for every project, fresh or cached.
      list: async function (_forceRefresh, _projectPath, mainsOwnRead) {
        // Off unless a spec sets window.__mockAgentListRejects = true: every read the
        // renderer makes rejects (a detection that fails), so the config store's agent
        // list stays unloaded. Main's own read (the third argument, passed by
        // mockWorkflowAgentRefusal) is not the renderer's and still answers.
        if (typeof window !== 'undefined' && window.__mockAgentListRejects && !mainsOwnRead) {
          throw new Error('Could not read the agent list');
        }
        // Tests can override per-agent fields (found, version, authenticated, etc.)
        // by setting window.__mockAgentListOverrides = { kimi: { found: true, authenticated: false }, ... }
        // before navigating to the page. Useful for exercising auth-state UI without
        // changing the default fixture, which keeps every non-Claude agent as not-installed.
        var overrides = (typeof window !== 'undefined' && window.__mockAgentListOverrides) || {};
        var defaults = [
          {
            name: 'claude', displayName: 'Claude Code', found: true, path: '/usr/bin/claude', version: '2.1.72',
            permissions: [
              { mode: 'plan', label: 'Plan (Read-Only)' },
              { mode: 'dontAsk', label: "Don't Ask (Deny Unless Allowed)" },
              { mode: 'default', label: 'Default (Allowlist)' },
              { mode: 'acceptEdits', label: 'Accept Edits' },
              { mode: 'auto', label: 'Auto (Classifier)' },
              { mode: 'bypassPermissions', label: 'Bypass (Unsafe)' },
            ],
            defaultPermission: 'acceptEdits',
            supportsSummarize: true,
            // Claude's adapter says how it publishes (artifactPublishing), so it can publish an artifact.
            publishesArtifacts: true,
            // KEEP IN SYNC with canReadTurnUserMessages: Claude reads a turn's
            // window, so a Text match on the user's message can run (#1078).
            reportsTurnEnd: true,
            reportsUserMessages: true,
            // KEEP IN SYNC with ClaudeAdapter.answerFromContext: gates the Knowledge
            // Graph's Ask on the capability rather than on the agent's name.
            supportsAnswerFromContext: true,
            // KEEP IN SYNC with ClaudeAdapter.answerCapabilities. `model: true` is
            // what makes the Answering model setting required for Claude, and
            // `defaultEffort` is the level the Answering effort row shows unset.
            answerCapabilities: { streaming: true, search: true, model: true, effort: true, defaultEffort: 'low' },
            // KEEP IN SYNC with each adapter's `kangenticMcp` and canBeWorkflowAgent(adapter)
            // (every entry below carries both; tests/unit/mock-agent-list-parity.test.ts
            // pins them). Claude reaches the MCP server per session and resumes by an
            // id Kangentic chose, so it can be the Workflow agent.
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            // supportsPlanAutoApproval is stamped from PLAN_APPROVING_AGENTS below.
            // KEEP IN SYNC with ClaudeAdapter.reportsRateLimits: gates the ContextBar
            // rate-limit pill on the agent capability (account-wide snapshot).
            reportsRateLimits: true,
            // KEEP IN SYNC with ClaudeAdapter.pastedImageNativeExtensions: the image
            // extensions Claude attaches natively from a bracketed-paste path, so the
            // renderer pastes the bare quoted path for these.
            pastedImageNativeExtensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'],
            // KEEP IN SYNC with ClaudeAdapter.pastedImageReferenceTemplate: the fallback
            // text pasted for an image outside the native set (bmp, svg).
            pastedImageReferenceTemplate: 'Read this image: {path} ',
            // Capabilities mirror what discoverClaudeCapabilities() would return
            // for a real Claude install: parsed from `claude --help` plus the
            // user's `availableModels` setting. Tests can override per-agent
            // shape via window.__mockAgentListOverrides; clear `models` to
            // exercise the free-form input fallback.
            capabilities: {
              effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
              supportsModelOverride: true,
              models: ['opus', 'sonnet', 'haiku'],
            },
          },
          {
            name: 'codex', displayName: 'Codex CLI', found: false, path: null, version: null,
            // KEEP IN SYNC with codexPermissions(false) in src/main/agent/adapters/codex/permissions.ts:
            // the entries every Codex has. "Approve for me" is added per installed CLI, which the mock has none of.
            permissions: [
              { mode: 'plan', label: 'Read Only' },
              { mode: 'dontAsk', label: 'Read Only, Never Ask' },
              { mode: 'default', label: 'Ask for approval' },
              { mode: 'acceptEdits', label: 'Workspace Write, Never Ask' },
              { mode: 'bypassPermissions', label: 'Full Access' },
            ],
            defaultPermission: 'acceptEdits',
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            // KEEP IN SYNC with CodexAdapter.launchOptions in
            // src/main/agent/adapters/codex/codex-adapter.ts - the only agent
            // that declares a launch option today, so the Agent tab's launch
            // option row has exactly one agent to render it for in tests.
            launchOptions: [{
              id: 'disableApps',
              label: 'Disable ChatGPT Apps',
              description: "Skips Codex's optional ChatGPT Apps connector, which can hang startup. Doesn't touch your global config.",
              default: false,
            }],
          },
          {
            name: 'gemini', displayName: 'Gemini CLI', found: false, path: null, version: null,
            permissions: [
              { mode: 'plan', label: 'Plan (Read-Only Research)' },
              { mode: 'default', label: 'Default (Confirm Actions)' },
              { mode: 'acceptEdits', label: 'Auto Edit (Auto-Approve Edits)' },
              { mode: 'bypassPermissions', label: 'YOLO (Auto-Approve All)' },
            ],
            defaultPermission: 'acceptEdits',
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
          },
          {
            name: 'qwen', displayName: 'Qwen Code', found: false, path: null, version: null,
            // KEEP IN SYNC with QwenAdapter.permissions in src/main/agent/adapters/qwen-code/qwen-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan (Read-Only Research)' },
              { mode: 'default', label: 'Default (Confirm Actions)' },
              { mode: 'acceptEdits', label: 'Auto Edit (Auto-Approve Edits)' },
              { mode: 'auto', label: 'Auto (Classifier Approves Safe Actions)' },
              { mode: 'bypassPermissions', label: 'YOLO (Auto-Approve All)' },
            ],
            defaultPermission: 'acceptEdits',
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
          },
          {
            name: 'aider', displayName: 'Aider', found: false, path: null, version: null,
            permissions: [
              { mode: 'plan', label: 'Ask (Read-Only Questions)' },
              { mode: 'default', label: 'Code (Confirm Changes)' },
              { mode: 'acceptEdits', label: 'Architect (Two-Model Design)' },
              { mode: 'bypassPermissions', label: 'Auto Yes (Skip Confirmations)' },
            ],
            defaultPermission: 'bypassPermissions',
          },
          {
            name: 'cursor', displayName: 'Cursor CLI', found: false, path: null, version: null,
            // KEEP IN SYNC with CursorAdapter.permissions and defaultPermission in src/main/agent/adapters/cursor/cursor-adapter.ts
            permissions: [
              { mode: 'default', label: 'Interactive (Confirm Changes)' },
              { mode: 'acceptEdits', label: 'Interactive (Skip Approvals)' },
              { mode: 'plan', label: 'Plan (Read-Only)' },
              { mode: 'bypassPermissions', label: 'Non-Interactive (Full Access)' },
            ],
            defaultPermission: 'bypassPermissions',
            supportsSummarize: true,
            // An interactive session prints no id, so `create-chat` names one before launch.
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
          },
          {
            name: 'warp', displayName: 'Oz CLI', found: false, path: null, version: null,
            // KEEP IN SYNC with WarpAdapter.permissions and WarpAdapter.liveTelemetryUnsupported
            // in src/main/agent/adapters/warp/warp-adapter.ts
            permissions: [
              { mode: 'default', label: 'Default (set by your Warp agent profile)' },
            ],
            defaultPermission: 'default',
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: false,
            liveTelemetryUnsupported: {
              unavailableLabel: 'Telemetry: none',
              unavailableTitle:
                'Oz CLI does not report live telemetry to Kangentic.\n' +
                'Its own output in the terminal shows what the run did.',
            },
          },
          {
            name: 'copilot', displayName: 'GitHub Copilot CLI', found: false, path: null, version: null,
            permissions: [
              { mode: 'plan', label: 'Plan (Read-Only)' },
              { mode: 'dontAsk', label: 'Plan Non-Interactive (CI)' },
              { mode: 'default', label: 'Default (Confirm Actions)' },
              { mode: 'acceptEdits', label: 'Allow File Edits' },
              { mode: 'auto', label: 'Assisted Approvals' },
              { mode: 'bypassPermissions', label: 'YOLO (Full Access)' },
            ],
            defaultPermission: 'acceptEdits',
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
          },
          {
            name: 'kimi', displayName: 'Kimi Code', found: false, path: null, version: null,
            // KEEP IN SYNC with KimiAdapter.permissions in src/main/agent/adapters/kimi/kimi-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan (Read-Only)' },
              { mode: 'default', label: 'Always Ask' },
              { mode: 'auto', label: 'Ask When Needed (YOLO)' },
              { mode: 'bypassPermissions', label: 'Never Ask (Auto)' },
            ],
            defaultPermission: 'default',
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: false,
          },
          {
            name: 'opencode', displayName: 'OpenCode', found: false, path: null, version: null,
            // KEEP IN SYNC with OpenCodeAdapter.permissions in src/main/agent/adapters/opencode/opencode-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan' },
              { mode: 'default', label: 'Default Agent' },
              { mode: 'acceptEdits', label: 'Build' },
              { mode: 'bypassPermissions', label: 'Build (Auto-approve)' },
            ],
            defaultPermission: 'acceptEdits',
            // KEEP IN SYNC with OpenCodeAdapter.liveTelemetryUnsupported
            liveTelemetryUnsupported: {
              unavailableLabel: 'Telemetry: TUI only',
              unavailableTitle:
                'A local OpenCode session reports telemetry once its first turn starts. A remote one never does.\n' +
                'The TUI shows the model, context and cost.',
            },
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            // KEEP IN SYNC with OpenCodeAdapter.remoteExecution.info. OpenCode and
            // the Kilo CLI below are the two agents that declare this capability.
            remoteExecution: {
              urlPlaceholder: 'http://10.0.0.5:4096',
              authKind: 'basic',
              workingDirectoryScope: 'per-invocation',
              remoteModeCaveat: 'The server is the authority for providers, models, and MCP tools in remote mode.',
            },
          },
          {
            name: 'kilo', displayName: 'Kilo CLI', found: false, path: null, version: null,
            // KEEP IN SYNC with KiloAdapter.permissions in src/main/agent/adapters/kilo/kilo-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan' },
              { mode: 'default', label: 'Default Agent' },
              { mode: 'acceptEdits', label: 'Code' },
              { mode: 'bypassPermissions', label: 'Code (Auto-approve)' },
            ],
            defaultPermission: 'acceptEdits',
            // KEEP IN SYNC with KiloAdapter.liveTelemetryUnsupported
            liveTelemetryUnsupported: {
              unavailableLabel: 'Telemetry: TUI only',
              unavailableTitle:
                'A local Kilo CLI session reports telemetry once its first turn starts. A remote one never does.\n' +
                'The TUI shows the model, context and cost.',
            },
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            // KEEP IN SYNC with KiloAdapter.remoteExecution.info
            remoteExecution: {
              urlPlaceholder: 'http://10.0.0.5:4096',
              authKind: 'basic',
              workingDirectoryScope: 'per-invocation',
              remoteModeCaveat:
                'The server is the authority for providers, models, and MCP tools in remote mode. ' +
                'The Kangentic MCP server and the activity-tracking plugin are not available for remote ' +
                'Kilo CLI sessions, since the server read its config when it started. ' +
                'Leave the username empty to use the server default, kilo.',
            },
          },
          {
            name: 'droid', displayName: 'Droid', found: false, path: null, version: null,
            // KEEP IN SYNC with DroidAdapter.permissions and DroidAdapter.liveTelemetryUnsupported
            // in src/main/agent/adapters/droid/droid-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Spec Mode (Plan First)' },
              { mode: 'default', label: 'Default (Ask for Each Action)' },
              { mode: 'acceptEdits', label: 'Auto Low (Safe Edits)' },
              { mode: 'auto', label: 'Auto Medium (Local Development)' },
              { mode: 'bypassPermissions', label: 'Auto High (Push and Deploy)' },
            ],
            defaultPermission: 'default',
            supportsSummarize: true,
            reportsTurnEnd: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            liveTelemetryUnsupported: {
              unavailableLabel: 'Telemetry: TUI only',
              unavailableTitle:
                'Droid does not stream live telemetry to Kangentic.\n' +
                'Run /cost or /context inside the Droid TUI to see model, tokens, and cost.\n' +
                'Tracked upstream: Factory-AI/factory (see docs/integrations/agents/droid.md).',
            },
          },
          {
            name: 'ollama', displayName: 'Ollama', found: false, path: null, version: null,
            // KEEP IN SYNC with OllamaAdapter.permissions and OllamaAdapter.liveTelemetryUnsupported
            // in src/main/agent/adapters/ollama/ollama-adapter.ts
            permissions: [
              { mode: 'default', label: 'Chat' },
            ],
            defaultPermission: 'default',
            liveTelemetryUnsupported: {
              unavailableLabel: 'Telemetry: none',
              unavailableTitle: 'Ollama does not report live telemetry to Kangentic.',
            },
          },
          {
            name: 'grok', displayName: 'Grok Build', found: false, path: null, version: null,
            // KEEP IN SYNC with GrokAdapter.permissions in src/main/agent/adapters/grok/grok-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan Mode (read-only)' },
              { mode: 'default', label: 'Default (ask for approval)' },
              { mode: 'acceptEdits', label: 'Accept Edits' },
              { mode: 'auto', label: 'Auto (model decides when to ask)' },
              { mode: 'dontAsk', label: 'Never Ask (auto-deny)' },
              { mode: 'bypassPermissions', label: 'Dangerous Full Access' },
            ],
            defaultPermission: 'acceptEdits',
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            // KEEP IN SYNC with GrokAdapter.answerFromContext / answerCapabilities:
            // a second answering agent with its own effort levels, so a spec can
            // switch agents by marking it found.
            supportsAnswerFromContext: true,
            answerCapabilities: { streaming: false, search: false, model: true, effort: true, defaultEffort: 'low' },
          },
          {
            name: 'antigravity', displayName: 'Antigravity CLI', found: false, path: null, version: null,
            supportsSummarize: true,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: false,
            // KEEP IN SYNC with AntigravityAdapter.permissions and AntigravityAdapter.liveTelemetryUnsupported
            // in src/main/agent/adapters/antigravity/antigravity-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan (Read-Only Research)' },
              { mode: 'default', label: 'Default (Saved Agent Mode)' },
              { mode: 'acceptEdits', label: 'Accept Edits (Auto-Approve Edits)' },
              { mode: 'auto', label: 'Auto (Sandbox + Review)' },
              { mode: 'bypassPermissions', label: 'Skip Permissions (Auto-Approve All)' },
            ],
            defaultPermission: 'acceptEdits',
            // KEEP IN SYNC with AntigravityAdapter.reportsRateLimits (its status line's quota buckets).
            reportsRateLimits: true,
            liveTelemetryUnsupported: {
              unavailableLabel: 'Telemetry: TUI only',
              unavailableTitle:
                'This Antigravity session has not reported live telemetry to Kangentic.\n' +
                'Older agy versions cannot; the agy TUI footer shows the active\n' +
                'model and effort.',
            },
          },
          {
            name: 'goose', displayName: 'Goose CLI', found: false, path: null, version: null,
            kangenticMcp: 'per-session',
            supportsWorkflowAgent: true,
            supportsSummarize: true,
            // KEEP IN SYNC with GooseAdapter (src/main/agent/adapters/goose/goose-adapter.ts):
            // pastedImageReferenceTemplate, supportsWslCli, answerFromContext and its
            // answerCapabilities, and discoverCapabilities' free-form model override.
            pastedImageReferenceTemplate: 'Read this image: {path} ',
            supportsWslCli: true,
            supportsAnswerFromContext: true,
            answerCapabilities: { streaming: false, search: false, model: true, effort: false },
            capabilities: { supportsModelOverride: true },
            // KEEP IN SYNC with GooseAdapter.permissions in src/main/agent/adapters/goose/goose-adapter.ts
            permissions: [
              { mode: 'plan', label: 'Plan (Chat Only, No File Access)' },
              { mode: 'default', label: 'Default (Smart Approve)' },
              { mode: 'bypassPermissions', label: 'Auto (Skip All Approvals)' },
            ],
            defaultPermission: 'default',
          },
        ];
        var inventory = defaults.map(function (agent) {
          var override = overrides[agent.name];
          // What lets a plan column's Plan approval offer Automatic for the agent.
          var withPlanApproval = PLAN_APPROVING_AGENTS.indexOf(agent.name) !== -1
            ? Object.assign({}, agent, { supportsPlanAutoApproval: true })
            : agent;
          return override ? Object.assign({}, withPlanApproval, override) : withPlanApproval;
        });
        // A remote project's agents run on its host, so main answers with what the host has: the CLI's
        // name in place of a path, the host's version, and no capabilities (they come from running the
        // CLI). Claude is installed there unless a spec sets window.__mockHostAgents =
        // { codex: 'found', claude: 'missing' | 'unknown' | 'unsupported' }; any other agent is missing.
        // window.__mockHostAgentVersions = { claude: '2.1.300' } is the version a found CLI answers
        // with on the host, for a frame whose terminal prints one; the default is 2.1.80.
        var targetProject = _projectPath
          ? projects.find(function (project) { return project.path === _projectPath; })
          : projects.find(function (project) { return project.id === currentProjectId; });
        if (!targetProject || !targetProject.remote) return inventory;
        var hostStates = (typeof window !== 'undefined' && window.__mockHostAgents) || {};
        var hostVersions = (typeof window !== 'undefined' && window.__mockHostAgentVersions) || {};
        return inventory.map(function (agent) {
          var status = hostStates[agent.name] || (agent.name === 'claude' ? 'found' : 'missing');
          // 'unsupported' is an agent with no CLI name on a host (main's buildHostAgentList): not found, no
          // hostStatus, and unsupportedOnHost set.
          if (status === 'unsupported') {
            var unsupported = Object.assign({}, agent, {
              hostId: targetProject.remote.hostId,
              found: false,
              path: null,
              version: null,
              unsupportedOnHost: true,
            });
            delete unsupported.capabilities;
            return unsupported;
          }
          var hostEntry = Object.assign({}, agent, {
            hostId: targetProject.remote.hostId,
            hostStatus: status,
            found: status === 'found',
            path: agent.name,
            version: status === 'found' ? (hostVersions[agent.name] || '2.1.80') : null,
            detectionError: status === 'unknown' ? 'ssh: connect to host lab port 22: Connection timed out' : undefined,
          });
          delete hostEntry.capabilities;
          return hostEntry;
        });
      },
      // Tests can set window.__mockProbeExecutionServer = function (agentName) { ... }
      // to control the "Test connection" result; default is a reachable stub.
      probeExecutionServer: async function (agentName) {
        if (typeof window !== 'undefined' && typeof window.__mockProbeExecutionServer === 'function') {
          return window.__mockProbeExecutionServer(agentName);
        }
        return { reachable: true, version: '1.14.25' };
      },
      // Main fires this once it has read every agent for real after a launch and the
      // answer differs from the list the launch was shown. A spec plays that moment
      // with window.__mockAgentListChanged(), usually after changing
      // window.__mockAgentListOverrides so the re-list reads something new.
      onListChanged: function (callback) {
        agentListChangedListeners.push(callback);
        return function () {
          var index = agentListChangedListeners.indexOf(callback);
          if (index !== -1) agentListChangedListeners.splice(index, 1);
        };
      },
    },

    handoffs: {
      list: async function (_taskId) {
        return [];
      },
    },

    // Task-detail ownership. There is exactly ONE renderer under test, so a
    // handover always resolves to "open here"; what this mock genuinely exercises
    // is the never-open-twice rule and the derived syncOwned / releaseAllFor
    // lifecycle (there is no claim/release pair - see
    // .claude/rules/derived-detail-ownership.md). `__owners` is exposed so a spec
    // can assert ownership directly.
    taskDetailOwnership: {
      // key -> { host }. Mirrors main's DetailOwnerRegistry closely enough to
      // exercise the real rule: the requester wins, and the previous holder is
      // told to close. `__owners` is exposed so a spec can assert ownership.
      __owners: {},
      requestOpen: function (projectId, taskId, host) {
        var key = projectId + ':' + taskId;
        var owners = window.electronAPI.taskDetailOwnership.__owners;
        var existing = owners[key] || null;
        if (existing && existing.host === host) {
          return Promise.resolve({
            kind: 'focused-existing',
            owner: { webContentsId: 1, host: host },
          });
        }
        if (existing) {
          var closers = (window.__mockDetailCloseHereListeners || []).slice();
          for (var c = 0; c < closers.length; c++) closers[c](projectId, taskId, existing.host);
        }
        var listeners = (window.__mockDetailOpenHereListeners || []).slice();
        for (var i = 0; i < listeners.length; i++) listeners[i](projectId, taskId, host);
        return Promise.resolve({
          kind: 'open-here',
          owner: { webContentsId: 1, host: host },
          closedElsewhere: existing,
        });
      },
      // Ownership is DERIVED: a host reports the COMPLETE set of details it has
      // mounted and main reconciles to match, so a lost message cannot strand a
      // claim. Mirrors `DetailOwnerRegistry.syncOwned`, including the two asymmetric
      // halves that make a handover converge in either order:
      //   - remove only keys THIS host owns (a stale report cannot erase the new
      //     owner's key);
      //   - an add may displace another host, which is then told to close.
      // Single renderer here, so the host alone is the scope.
      syncOwned: function (host, entries) {
        var owners = window.electronAPI.taskDetailOwnership.__owners;
        var reported = {};
        var index;
        for (index = 0; index < entries.length; index++) {
          reported[entries[index].projectId + ':' + entries[index].taskId] = true;
        }

        var key;
        for (key in owners) {
          if (!Object.prototype.hasOwnProperty.call(owners, key)) continue;
          if (owners[key].host !== host) continue;
          if (reported[key]) continue;
          delete owners[key];
        }

        for (index = 0; index < entries.length; index++) {
          var entry = entries[index];
          key = entry.projectId + ':' + entry.taskId;
          var previous = owners[key] || null;
          if (previous && previous.host === host) continue;
          owners[key] = { webContentsId: 1, host: host };
          if (!previous) continue;
          var closers = (window.__mockDetailCloseHereListeners || []).slice();
          for (var c = 0; c < closers.length; c++) {
            closers[c](entry.projectId, entry.taskId, previous.host);
          }
        }
      },
      onOpenHere: function (callback) {
        if (!window.__mockDetailOpenHereListeners) window.__mockDetailOpenHereListeners = [];
        window.__mockDetailOpenHereListeners.push(callback);
        return function () {
          var listeners = window.__mockDetailOpenHereListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      onCloseHere: function (callback) {
        if (!window.__mockDetailCloseHereListeners) window.__mockDetailCloseHereListeners = [];
        window.__mockDetailCloseHereListeners.push(callback);
        return function () {
          var listeners = window.__mockDetailCloseHereListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      // Details held by ANOTHER renderer. The mock is a single renderer, so real
      // ownership here is never remote; a test simulates a detached monitor via
      // window.__mockSetRemoteDetailOwners([{ projectId, taskId }]).
      onRemoteOwnersChanged: function (callback) {
        if (!window.__mockDetailRemoteOwnerListeners) window.__mockDetailRemoteOwnerListeners = [];
        window.__mockDetailRemoteOwnerListeners.push(callback);
        return function () {
          var listeners = window.__mockDetailRemoteOwnerListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    },

    analytics: {
      // Records rather than discarding, like the other fire-and-forget mocks, so a
      // UI test can assert what a boundary actually reported.
      // context carries { boundary, panel? }.
      trackRendererError: function (message, context) {
        window.__mockTrackRendererErrorCalls = window.__mockTrackRendererErrorCalls || [];
        window.__mockTrackRendererErrorCalls.push({ message: message, context: context });
      },
      trackFeatureUsed: function (feature) {
        window.__mockTrackFeatureUsedCalls = window.__mockTrackFeatureUsedCalls || [];
        window.__mockTrackFeatureUsedCalls.push(feature);
      },
      // A fixed, made-up install id in the real id's shape (the first 32 hex
      // characters of an HMAC-SHA256 digest; see src/main/analytics/client-id.ts).
      getClientId: async function () {
        return window.__mockAnalyticsClientId !== undefined
          ? window.__mockAnalyticsClientId
          : '3f9a6c2e8b1d4f7a9e0c5b2d6a8f1e4c';
      },
      // Sentry never initializes under the UI harness.
      errorReportingEnabled: false,
    },

    app: {
      getVersion: async function () {
        return '0.1.0';
      },
      // The dev restart. A page cannot restart, so the mock counts the calls a
      // UI test reads (`__mockAppRestartCalls`) and stays up.
      restart: async function () {
        window.__mockAppRestartCalls = (window.__mockAppRestartCalls || 0) + 1;
      },
    },

    shell: {
      getAvailable: async function () {
        return [];
      },
      getDefault: async function () {
        return 'bash';
      },
      openPath: async function (targetPath) {
        // Test hook: record window.__mockOpenedPaths; '' is success, as in Electron.
        if (typeof window !== 'undefined') {
          window.__mockOpenedPaths = window.__mockOpenedPaths || [];
          window.__mockOpenedPaths.push(targetPath);
        }
        return '';
      },
      openExternal: async function () {
        // Test hook: record external-open calls so a test can assert the URL.
        // Shares window.__openedExternalUrls with the ad-hoc openExternal
        // patches in pr-link-badge.spec.ts / settings-panel.spec.ts (both
        // replace this function wholesale before use, so there is no
        // double-recording risk).
        if (typeof window !== 'undefined') {
          window.__openedExternalUrls = window.__openedExternalUrls || [];
          window.__openedExternalUrls.push(arguments[0]);
        }
        return;
      },
      showItemInFolder: async function () {
        // Test hook: record reveal-in-OS calls so a test can assert the path.
        if (typeof window !== 'undefined') {
          window.__mockShowItemInFolderCalls = window.__mockShowItemInFolderCalls || [];
          window.__mockShowItemInFolderCalls.push(arguments[0]);
        }
        return;
      },
      exec: async function (/* command, cwd */) {
        return { pid: 12345 };
      },
    },

    font: {
      getAvailable: async function () {
        return ['Cascadia Code', 'Consolas', 'Courier New', 'Fira Code', 'JetBrains Mono', 'Menlo'];
      },
    },

    git: {
      // forceRefresh is accepted to match the real API surface but ignored:
      // the mock always returns the fixture, fresh or cached alike.
      detect: async function (_forceRefresh) {
        return { found: true, path: '/usr/bin/git', version: '2.43.0', meetsMinimum: true };
      },
      // `projectId` lists another project's branches, as main's git:listBranches
      // does: seed them per project with window.__mockGitBranchesByProject =
      // { [projectId]: string[] }. Every other read gets the one fixed list.
      // Each answer is main's shape, `{ name, local }`. A seed may list plain
      // names (origin branches) or `{ name, local }` rows; window.__mockGitLocalBranches
      // appends local-only rows to the default list.
      listBranches: async function (projectId) {
        var toChoice = function (entry) {
          return typeof entry === 'string' ? { name: entry, local: false } : { name: entry.name, local: Boolean(entry.local) };
        };
        var byProject = window.__mockGitBranchesByProject || {};
        if (projectId && byProject[projectId]) return byProject[projectId].map(toChoice);
        var localNames = window.__mockGitLocalBranches || [];
        return ['main', 'develop', 'feature/auth', 'feature/dashboard', 'fix/login-bug'].map(toChoice)
          .concat(localNames.map(function (name) { return { name: name, local: true }; }));
      },
      // What main's git:resolveRef answers for a typed base. A listed branch is a
      // branch, a 7 to 40 hex string is a commit, and anything else is git's own
      // miss unless seeded: window.__mockGitRefs = { [ref]: { kind, sha } }, or
      // { error } to answer with that stderr, or { reason, error } for one of
      // main's own misses ('not-a-base', 'option-shaped', ...). Every call is
      // recorded in window.__mockGitResolveRefCalls as { ref, projectId, fetchTag }.
      resolveRef: async function (ref, projectId, options) {
        var typed = String(ref || '').trim();
        window.__mockGitResolveRefCalls = window.__mockGitResolveRefCalls || [];
        window.__mockGitResolveRefCalls.push({ ref: typed, projectId: projectId || null, fetchTag: Boolean(options && options.fetchTag) });
        if (!typed) return { ok: false, reason: 'empty', error: 'Type a branch, tag or commit.' };
        if (typed.charAt(0) === '-') return { ok: false, reason: 'option-shaped', error: "'" + typed + "' starts with a dash, so git would read it as an option." };
        var seeded = (window.__mockGitRefs || {})[typed];
        if (seeded && seeded.error) return { ok: false, reason: seeded.reason || 'git', error: seeded.error };
        if (seeded) return { ok: true, kind: seeded.kind, sha: seeded.sha };
        var branches = await this.listBranches(projectId);
        if (branches.some(function (branch) { return branch.name === typed; })) return { ok: true, kind: 'branch', sha: 'a'.repeat(40) };
        if (/^[0-9a-f]{7,40}$/i.test(typed)) return { ok: true, kind: 'commit', sha: (typed.toLowerCase() + '0'.repeat(40)).slice(0, 40) };
        return { ok: false, reason: 'git', error: 'fatal: Needed a single revision' };
      },
      diffFiles: async function (request) {
        // Test hook: seed a diff fixture via window.__mockGitDiff = { files: [...] }
        // where each file is { path, status, binary?, insertions?, deletions?,
        // original, modified, language? }, or per-scope via
        // window.__mockGitDiffByScope = { working: {...}, staged: {...}, branch: {...} }.
        // Default stays empty.

        // Test hook: record every diffFiles call (scope + commitOid + whether
        // the request carries a 'commitOid' key at all) so a test can assert
        // how many calls actually fired, with what params, and from which
        // call site - used to verify ChangesPanel's fetchFiles
        // in-flight/pending-rerun guard (a burst of fs.watch fires while a
        // call is in flight must coalesce into a single queued rerun, not one
        // call per fire). fetchFiles always passes a literal `commitOid:
        // changesSelectedCommit ?? undefined` key (present even when
        // undefined); the separate, unguarded fetchUncommittedCount never
        // includes that key - hasCommitOidKey lets a test isolate fetchFiles's
        // own call sequence from fetchUncommittedCount's independent calls.
        if (typeof window !== 'undefined') {
          window.__mockGitDiffFilesCalls = window.__mockGitDiffFilesCalls || [];
          window.__mockGitDiffFilesCalls.push({
            scope: request && request.scope,
            commitOid: (request && request.commitOid) || null,
            hasCommitOidKey: Object.prototype.hasOwnProperty.call(request || {}, 'commitOid'),
          });
        }
        // Test hook: make diffFiles return a controlled promise so a test can
        // hold a call in flight and observe the overlapping-fetch guard. Set
        // window.__mockGitDiffFilesDeferred = true before triggering the
        // call; each call then hangs until its own resolver (appended to
        // window.__mockGitDiffFilesResolvers, in call order) is invoked.
        if (typeof window !== 'undefined' && window.__mockGitDiffFilesDeferred) {
          var diffFilesResolveRef;
          var diffFilesPending = new Promise(function (res) { diffFilesResolveRef = res; });
          window.__mockGitDiffFilesResolvers = window.__mockGitDiffFilesResolvers || [];
          window.__mockGitDiffFilesResolvers.push(diffFilesResolveRef);
          await diffFilesPending;
        }
        var fixture = resolveGitDiffFixture(request);
        if (fixture && Array.isArray(fixture.files)) {
          var totalInsertions = 0;
          var totalDeletions = 0;
          var files = fixture.files.map(function (entry) {
            totalInsertions += entry.insertions || 0;
            totalDeletions += entry.deletions || 0;
            return {
              path: entry.path,
              status: entry.status || 'M',
              binary: entry.binary || false,
              insertions: entry.insertions || 0,
              deletions: entry.deletions || 0,
              oldPath: entry.oldPath,
            };
          });
          return { files: files, totalInsertions: totalInsertions, totalDeletions: totalDeletions };
        }
        return { files: [], totalInsertions: 0, totalDeletions: 0 };
      },
      fileContent: async function (request) {
        // Test hook: make fileContent() return a controlled promise so a test
        // can observe a synchronous stale-cache-serve before the corrective
        // background fetch resolves (see the ContentCacheEntry
        // stale-while-revalidate path in ChangesPanel.tsx). Set
        // window.__mockGitFileContentDeferred = true before triggering the
        // call; it hangs until window.__mockGitFileContentResolve() is called.
        if (typeof window !== 'undefined' && window.__mockGitFileContentDeferred) {
          window.__mockGitFileContentDeferred = false;
          var resolveRef;
          var pending = new Promise(function (res) { resolveRef = res; });
          window.__mockGitFileContentResolve = resolveRef;
          await pending;
        }
        var fixture = resolveGitDiffFixture(request);
        if (fixture && Array.isArray(fixture.files)) {
          var match = fixture.files.find(function (entry) { return entry.path === (request && request.filePath); });
          if (match) {
            return {
              original: match.original || '',
              modified: match.modified || '',
              language: match.language || 'plaintext',
            };
          }
        }
        return { original: '', modified: '', language: 'plaintext' };
      },
      // Image bytes for the Changes panel's image view, mirroring
      // DiffService.getImageContent. A fixture entry carries the bytes as
      // `originalImageBase64` / `modifiedImageBase64`; an SVG entry with no
      // base64 is read from its `original` / `modified` text, UTF-8 encoded,
      // as main reads the file. `originalImageSize` / `modifiedImageSize`
      // override the reported size, and a size over the 10 MB preview cap
      // reports 'too-large' with no bytes, as main does. A side with neither
      // reads 'unreadable', and bytes that start with the Git LFS pointer
      // header read 'lfs-pointer'. Added/Untracked have no original side and
      // Deleted has no modified side.
      //
      // Each side's fingerprint is derived from its bytes, so a side whose
      // fixture bytes were swapped reads as changed, and a side matching the
      // request's `knownFingerprints` answers 'unchanged' with no bytes, as
      // main does. Test hooks: every call is recorded in
      // window.__mockGitFileImageCalls ({ filePath, knownFingerprints, result },
      // each result side reduced to its kind and fingerprint),
      // window.__mockGitFileImageDeferred = true holds the next call until
      // window.__mockGitFileImageResolve() is called, and every call for a
      // path listed in window.__mockGitFileImageRejectPaths rejects, as the IPC
      // call does when main throws (a worktree removed under the panel). The
      // reject is keyed by path and lasts until the list is cleared, not one
      // call: a selection can read a file twice, and with a one-shot reject
      // whichever read landed last decided what showed. A rejected call is
      // recorded too, with `rejected: true` and no sides.
      fileImage: async function (request) {
        var rejectPaths = typeof window !== 'undefined' ? window.__mockGitFileImageRejectPaths : null;
        if (Array.isArray(rejectPaths) && rejectPaths.indexOf(request && request.filePath) !== -1) {
          window.__mockGitFileImageCalls = window.__mockGitFileImageCalls || [];
          window.__mockGitFileImageCalls.push({
            filePath: request.filePath,
            knownFingerprints: request.knownFingerprints,
            rejected: true,
            result: { original: null, modified: null },
          });
          throw new Error('Mock fileImage failure');
        }
        if (typeof window !== 'undefined' && window.__mockGitFileImageDeferred) {
          window.__mockGitFileImageDeferred = false;
          var resolveImageRef;
          var pendingImage = new Promise(function (resolve) { resolveImageRef = resolve; });
          window.__mockGitFileImageResolve = resolveImageRef;
          await pendingImage;
        }
        var IMAGE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
        var LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/';
        var status = (request && request.status) || 'M';
        var filePath = (request && request.filePath) || '';
        var knownFingerprints = (request && request.knownFingerprints) || {};
        var fixture = resolveGitDiffFixture(request);
        var match = fixture && Array.isArray(fixture.files)
          ? fixture.files.find(function (entry) { return entry.path === filePath; })
          : null;
        function bytesOf(base64, svgText) {
          if (base64) {
            var binary = atob(base64);
            var decoded = new Uint8Array(binary.length);
            for (var byteIndex = 0; byteIndex < binary.length; byteIndex++) decoded[byteIndex] = binary.charCodeAt(byteIndex);
            return decoded;
          }
          if (typeof svgText === 'string' && /\.svg$/i.test(filePath)) return new TextEncoder().encode(svgText);
          return null;
        }
        function fingerprintOf(bytes) {
          var hash = 5381;
          for (var hashIndex = 0; hashIndex < bytes.length; hashIndex++) hash = ((hash * 33) ^ bytes[hashIndex]) >>> 0;
          return 'mock:' + bytes.length + ':' + hash.toString(16);
        }
        function readSide(base64, svgText, sizeOverride, knownFingerprint) {
          if (typeof sizeOverride === 'number' && sizeOverride > IMAGE_PREVIEW_MAX_BYTES) {
            var tooLargeFingerprint = 'mock-size:' + sizeOverride;
            if (tooLargeFingerprint === knownFingerprint) return { kind: 'unchanged', fingerprint: tooLargeFingerprint };
            return { kind: 'too-large', size: sizeOverride, fingerprint: tooLargeFingerprint };
          }
          var bytes = bytesOf(base64, svgText);
          if (bytes === null) return { kind: 'unreadable' };
          var fingerprint = fingerprintOf(bytes);
          if (fingerprint === knownFingerprint) return { kind: 'unchanged', fingerprint: fingerprint };
          var head = String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, 0, LFS_POINTER_PREFIX.length));
          if (bytes.length <= 1024 && head === LFS_POINTER_PREFIX) {
            return { kind: 'lfs-pointer', size: bytes.length, fingerprint: fingerprint };
          }
          return { kind: 'bytes', size: typeof sizeOverride === 'number' ? sizeOverride : bytes.length, bytes: bytes, fingerprint: fingerprint };
        }
        var needsOriginal = status !== 'A' && status !== 'U';
        var needsModified = status !== 'D';
        var result = {
          original: needsOriginal
            ? readSide(match && match.originalImageBase64, match && match.original, match && match.originalImageSize, knownFingerprints.original)
            : null,
          modified: needsModified
            ? readSide(match && match.modifiedImageBase64, match && match.modified, match && match.modifiedImageSize, knownFingerprints.modified)
            : null,
        };
        if (typeof window !== 'undefined') {
          // Kinds and fingerprints only: the log outlives the call, and this
          // mock is also the web demo's bridge, so it must not hold every image.
          var summarize = function (side) { return side === null ? null : { kind: side.kind, fingerprint: side.fingerprint }; };
          window.__mockGitFileImageCalls = window.__mockGitFileImageCalls || [];
          window.__mockGitFileImageCalls.push({
            filePath: filePath,
            knownFingerprints: request && request.knownFingerprints,
            result: { original: summarize(result.original), modified: summarize(result.modified) },
          });
        }
        return result;
      },
      subscribeDiff: function () {},
      unsubscribeDiff: function () {},
      // Test hook: fire a live diff-changed push to every registered listener
      // via window.__mockFireDiffChanged(worktreePath), the watched folder the
      // real push names. Same listener-registry shape as onData /
      // onSpawnProgress above.
      onDiffChanged: function (callback) {
        if (!window.__mockDiffChangedListeners) window.__mockDiffChangedListeners = [];
        window.__mockDiffChangedListeners.push(callback);
        if (!window.__mockFireDiffChanged) {
          window.__mockFireDiffChanged = function (worktreePath) {
            var listeners = (window.__mockDiffChangedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](worktreePath); }
          };
        }
        return function () {
          var listeners = window.__mockDiffChangedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      checkPendingChanges: async function () {
        // Test hook: simulate a slow git probe so a test can observe the board
        // during the await window (the real round-trip is ~100ms on a worktree).
        // Set window.__mockCheckPendingChangesDelayMs before the drag.
        var delay = (typeof window !== 'undefined' && window.__mockCheckPendingChangesDelayMs) || 0;
        if (delay) await new Promise(function (resolve) { setTimeout(resolve, delay); });
        // Test hook: override the result (e.g. to force the confirm dialog).
        if (typeof window !== 'undefined' && window.__mockPendingChangesResult) {
          return window.__mockPendingChangesResult;
        }
        return { hasPendingChanges: false, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null };
      },
      prefetchRemotes: async function (checkPath) {
        // Test hook: record every prefetch so drag-prefetch-remotes.spec.ts can
        // assert the board warms the fetch for a worktree-backed card at drag
        // start and never for a card without a worktree.
        if (typeof window !== 'undefined') {
          window.__mockPrefetchRemotesCalls = window.__mockPrefetchRemotesCalls || [];
          window.__mockPrefetchRemotesCalls.push(checkPath);
          // Test hook: force this call to reject, so a test can pin that the
          // fire-and-forget `.catch(() => {})` in handleDragStart is load-bearing
          // and a rejecting prefetch cannot break the drag. Default off (falsy)
          // so no existing spec's behavior changes. Set
          // window.__mockPrefetchRemotesShouldReject = true before the drag.
          if (window.__mockPrefetchRemotesShouldReject) {
            throw new Error('mock prefetchRemotes rejection');
          }
        }
      },
      branchSummary: async function (request) {
        // Test hook: record every branchSummary call (worktreePath, projectPath,
        // baseBranch, refreshRemote) so a test can assert how the mount-only
        // remote-refresh opt-in (ChangesPanel's refreshBranchSummaryFromRemote)
        // differs from the flagless fs.watch refetch (fetchBranchSummary) -
        // used by changes-panel-remote-refresh.spec.ts. Mirrors the diffFiles
        // call log above.
        if (typeof window !== 'undefined') {
          window.__mockBranchSummaryCalls = window.__mockBranchSummaryCalls || [];
          window.__mockBranchSummaryCalls.push({
            worktreePath: (request && request.worktreePath) || null,
            projectPath: (request && request.projectPath) || null,
            baseBranch: (request && request.baseBranch) || null,
            refreshRemote: Boolean(request && request.refreshRemote),
          });
        }
        // Test hook: override the header context (branch name, ahead/behind, last commit).
        if (typeof window !== 'undefined' && window.__mockBranchSummary) {
          return window.__mockBranchSummary;
        }
        // Per-worktree summaries, as the sample install seeds them (one per task with a
        // worktree), keyed by worktree folder name.
        var summaryForWorktree = typeof window !== 'undefined'
          ? resolveByWorktree(window.__mockBranchSummaryByWorktree, (request && request.worktreePath) || '')
          : null;
        if (summaryForWorktree) return summaryForWorktree;
        return { currentBranch: null, ahead: 0, behind: 0, addsNothing: false, lastCommit: null };
      },
      // Test hook: window.__mockGitWorkState = a GitWorkState (any field left out
      // takes the default below), or { '<worktree folder name>': GitWorkState } under
      // window.__mockGitWorkStateByWorktree. Unseeded, a checkout is clean and pushed.
      // Every call is recorded in window.__mockGitWorkStateCalls.
      workState: async function (request) {
        window.__mockGitWorkStateCalls = window.__mockGitWorkStateCalls || [];
        window.__mockGitWorkStateCalls.push(request);
        var seeded = window.__mockGitWorkState
          || resolveByWorktree(window.__mockGitWorkStateByWorktree, (request && request.worktreePath) || '');
        return Object.assign({
          branch: 'task-branch', onBaseBranch: false, uncommittedFileCount: 0, stagedFileCount: 0,
          conflictedFileCount: 0, unpushedCommitCount: 0, aheadOfBaseCount: 0, addsNothingToBase: false,
          hasRemote: true, pushTarget: 'task-branch', pushRepository: null, pushBlockedBy: null,
          pullRequestAhead: false, canCreatePullRequest: false, createPullRequestBlocked: null,
        }, seeded || {});
      },
      // Test hook: window.__mockPrSignInsMissing = { '<PR url>': '<host name>' } names
      // the links whose host has no sign-in. Unseeded, every host is connected. Every
      // call is recorded in window.__mockPrSignInsMissingCalls.
      prSignInsMissing: async function (prUrls) {
        window.__mockPrSignInsMissingCalls = window.__mockPrSignInsMissingCalls || [];
        window.__mockPrSignInsMissingCalls.push(prUrls);
        var seeded = window.__mockPrSignInsMissing || {};
        var missing = {};
        (prUrls || []).forEach(function (prUrl) {
          if (Object.prototype.hasOwnProperty.call(seeded, prUrl)) missing[prUrl] = seeded[prUrl];
        });
        return missing;
      },
      // Git actions. Test hooks: window.__mockGitActionResult = a GitActionResult for
      // every action (or { commit, push, pullPullRequest, createPullRequest } for one each);
      // window.__mockGitActionDeferred = true holds the next one until
      // window.__mockGitActionResolve() is called; every call is recorded in
      // window.__mockGitActionCalls as { action, target, input, projectId }.
      commit: function (target, input, projectId) { return runMockGitAction('commit', target, input, projectId); },
      push: function (target, projectId) { return runMockGitAction('push', target, null, projectId); },
      pullPullRequest: function (target, projectId) { return runMockGitAction('pullPullRequest', target, null, projectId); },
      createPullRequest: function (target, input, projectId) { return runMockGitAction('createPullRequest', target, input, projectId); },
      // Test hooks: window.__mockGitDraft = { text, drafted }; window.__mockGitDraftDeferred
      // = true holds the next draft until window.__mockGitDraftResolve() is called.
      draftText: async function (target, input, projectId) {
        window.__mockGitDraftCalls = window.__mockGitDraftCalls || [];
        window.__mockGitDraftCalls.push({ target: target, input: input, projectId: projectId });
        if (window.__mockGitDraftDeferred) {
          window.__mockGitDraftDeferred = false;
          await new Promise(function (resolve) { window.__mockGitDraftResolve = resolve; });
        }
        return window.__mockGitDraft || { text: '', drafted: false };
      },
      // Stage and unstage whole files. Calls are recorded in window.__mockGitStageCalls
      // as { target, input, projectId }. window.__mockGitStageError = 'text' rejects the
      // next call with that text. When window.__mockGitDiffByScope seeds `working` and
      // `staged`, the named files move between them the way git's index would, and
      // stagedFileCount on window.__mockGitWorkState follows.
      stageFiles: async function (target, input, projectId) {
        window.__mockGitStageCalls = window.__mockGitStageCalls || [];
        window.__mockGitStageCalls.push({ target: target, input: input, projectId: projectId === undefined ? null : projectId });
        if (window.__mockGitStageError) {
          var stageError = window.__mockGitStageError;
          window.__mockGitStageError = null;
          throw new Error(stageError);
        }
        var byScope = window.__mockGitDiffByScope;
        if (!byScope) return;
        byScope.working = byScope.working || { files: [] };
        byScope.staged = byScope.staged || { files: [] };
        var from = input.staged ? byScope.working : byScope.staged;
        var to = input.staged ? byScope.staged : byScope.working;
        var named = input.paths === 'all' ? from.files.map(function (entry) { return entry.path; }) : input.paths;
        from.files = from.files.filter(function (entry) {
          if (named.indexOf(entry.path) === -1) return true;
          var existing = to.files.filter(function (other) { return other.path === entry.path; })[0];
          if (input.staged) {
            if (existing) existing.modified = entry.modified;
            else to.files.push(Object.assign({}, entry));
          } else if (existing) {
            existing.original = entry.original;
          } else {
            to.files.push(Object.assign({}, entry));
          }
          return false;
        });
        if (window.__mockGitWorkState) window.__mockGitWorkState.stagedFileCount = byScope.staged.files.length;
      },
      // A file's snapshot for the Discard confirm: window.__mockGitFileSnapshot
      // = { objectId } overrides; the default names the file by its path.
      fileSnapshot: async function (target, filePath, projectId) {
        window.__mockGitSnapshotCalls = window.__mockGitSnapshotCalls || [];
        window.__mockGitSnapshotCalls.push({ target: target, path: filePath, projectId: projectId === undefined ? null : projectId });
        var seededSnapshot = window.__mockGitFileSnapshot;
        return { path: filePath, objectId: seededSnapshot ? seededSnapshot.objectId : 'mock-' + filePath };
      },
      // Discard one file. Calls are recorded in window.__mockGitDiscardCalls;
      // window.__mockGitDiscardError = 'text' rejects the next call. The file
      // leaves the seeded `working` list.
      discardFile: async function (target, input, projectId) {
        window.__mockGitDiscardCalls = window.__mockGitDiscardCalls || [];
        window.__mockGitDiscardCalls.push({ target: target, input: input, projectId: projectId === undefined ? null : projectId });
        if (window.__mockGitDiscardError) {
          var discardError = window.__mockGitDiscardError;
          window.__mockGitDiscardError = null;
          throw new Error(discardError);
        }
        var byScope = window.__mockGitDiffByScope;
        if (byScope && byScope.working) {
          byScope.working.files = byScope.working.files.filter(function (entry) { return entry.path !== input.path; });
        }
      },
      worktreeHead: async function () {
        // Test hook: window.__mockWorktreeHead = { branch, sha } drives the
        // Command Terminal's branch-pill re-derive. Both null means "unknown",
        // which the renderer treats as keep-what-we-have, so a spec that never
        // sets it sees the spawn-time branch exactly as before.
        if (typeof window !== 'undefined' && window.__mockWorktreeHead) {
          return window.__mockWorktreeHead;
        }
        return { branch: null, sha: null };
      },
      commitGraph: async function (request) {
        // Test hook: seed the commit-graph pane via window.__mockCommitGraph =
        // { commits: [{ hash, shortHash, parents, authorName, authorTimestamp, subject }],
        //   tipHash, baseHash, mergeBaseHash, currentBranch, truncated }.
        if (typeof window !== 'undefined' && window.__mockCommitGraph) {
          return window.__mockCommitGraph;
        }
        // Per-worktree graphs (window.__mockCommitGraphByWorktree, keyed by worktree folder), as
        // the sample install seeds a scaffolded project's real history.
        var graphForWorktree = typeof window !== 'undefined'
          ? resolveByWorktree(window.__mockCommitGraphByWorktree, (request && request.worktreePath) || '')
          : null;
        if (graphForWorktree) return graphForWorktree;
        return { commits: [], tipHash: null, baseHash: null, mergeBaseHash: null, currentBranch: null, truncated: false };
      },
      taskChanges: async function (input) {
        // What a completed task changed (git:taskChanges). Test hook: seed per task via
        // window.__mockTaskChanges = { '<taskId>': { range, commits, files, totals, ... } };
        // any field left out takes the default below. Every call is recorded in
        // window.__mockTaskChangesCalls. Unseeded, a task has no commits, which is what
        // main answers for a task whose work it cannot find.
        var taskId = input && input.taskId;
        if (typeof window !== 'undefined') {
          window.__mockTaskChangesCalls = window.__mockTaskChangesCalls || [];
          window.__mockTaskChangesCalls.push({ projectId: input && input.projectId, taskId: taskId });
        }
        var seeded = (typeof window !== 'undefined' && window.__mockTaskChanges && window.__mockTaskChanges[taskId]) || null;
        if (seeded && seeded.reject) throw new Error(seeded.reject);
        var project = projects.find(function (candidate) { return candidate.id === (input && input.projectId); });
        return Object.assign({
          range: null,
          commits: [],
          truncated: false,
          files: [],
          totals: null,
          emptyReason: seeded ? null : 'no-commits',
          branchName: null,
          baseBranch: 'main',
          projectPath: project ? project.path : '/mock/project',
          webProviderName: null,
        }, seeded || {});
      },
      fileHistory: async function (request) {
        // Test hook: seed the file-history popover via window.__mockFileHistory =
        // { commits: [{ hash, shortHash, authorName, authorTimestamp, subject }] }.
        if (typeof window !== 'undefined' && window.__mockFileHistory) {
          return window.__mockFileHistory;
        }
        // Per-worktree, per-file (window.__mockFileHistoryByWorktree[folder][filePath]).
        var historyForWorktree = typeof window !== 'undefined'
          ? resolveByWorktree(window.__mockFileHistoryByWorktree, (request && request.worktreePath) || '')
          : null;
        var filePath = (request && request.filePath) || '';
        if (historyForWorktree && historyForWorktree[filePath]) return historyForWorktree[filePath];
        return { commits: [] };
      },
      blame: async function (request) {
        // Test hook: seed the blame gutter via window.__mockBlame =
        // { lines: [{ line, hash, shortHash, author, date }] }.
        if (typeof window !== 'undefined' && window.__mockBlame) {
          return window.__mockBlame;
        }
        // Per-worktree, per-file (window.__mockBlameByWorktree[folder][filePath]), the blame of
        // the working tree a recorded session left behind.
        var blameForWorktree = typeof window !== 'undefined'
          ? resolveByWorktree(window.__mockBlameByWorktree, (request && request.worktreePath) || '')
          : null;
        var blamePath = (request && request.filePath) || '';
        if (blameForWorktree && blameForWorktree[blamePath]) return blameForWorktree[blamePath];
        return { lines: [] };
      },
    },

    dialog: {
      // options matches the real API surface (title, message, buttonLabel,
      // defaultPath). The mock records it and returns the fixture path, dialog
      // chrome or not.
      selectFolder: async function (options) {
        // Tests read window.__mockSelectFolderLastOptions, and set
        // window.__mockSelectFolderCancel to answer as a dismissed dialog does.
        window.__mockSelectFolderLastOptions = options || null;
        if (window.__mockSelectFolderError) throw new Error(window.__mockSelectFolderError);
        if (window.__mockSelectFolderCancel) return null;
        var override = window.__mockFolderPath;
        if (override) {
          window.__mockFolderPath = null;
          return override;
        }
        return '/mock/path/test-project';
      },
      // window.__mockFilePath: the path selectFile() returns (consume-once); null is a cancel.
      // window.__mockFileGate: a promise selectFile() awaits before it answers (a dialog the user has not closed yet).
      selectFile: async function (_options) {
        if (window.__mockFileGate) await window.__mockFileGate;
        var override = window.__mockFilePath;
        if (override !== undefined) {
          window.__mockFilePath = undefined;
          return override;
        }
        return '/mock/home/.ssh/id_ed25519';
      },
    },

    backlogAttachments: {
      list: async function (/* backlogTaskId */) {
        return [];
      },
      add: async function (input) {
        return {
          id: 'ba-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
          backlog_task_id: input.backlog_task_id,
          filename: input.filename,
          file_path: '/mock/' + input.filename,
          media_type: input.media_type,
          size_bytes: input.data ? input.data.length : 0,
          created_at: new Date().toISOString(),
        };
      },
      remove: async function (/* id */) {},
      getDataUrl: async function (/* id */) {
        return 'data:image/png;base64,iVBORw0KGgo=';
      },
      open: async function (/* id */) { return ''; },
    },

    backlog: {
      list: async function () {
        return backlogTasks.slice().sort(function (a, b) { return a.position - b.position; });
      },
      create: async function (input) {
        var maxPos = backlogTasks.reduce(function (max, item) { return Math.max(max, item.position); }, -1);
        var item = {
          id: 'backlog-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
          title: input.title,
          description: input.description || '',
          priority: input.priority || 0,
          labels: input.labels || [],
          position: maxPos + 1,
          assignee: input.assignee || null,
          due_date: input.dueDate || null,
          item_type: input.itemType || null,
          external_id: input.externalId || null,
          external_source: input.externalSource || null,
          external_url: input.externalUrl || null,
          sync_status: input.syncStatus || null,
          external_metadata: input.externalMetadata || null,
          attachment_count: input.pendingAttachments ? input.pendingAttachments.length : 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        backlogTasks.push(item);
        return item;
      },
      update: async function (input) {
        var item = backlogTasks.find(function (i) { return i.id === input.id; });
        if (!item) throw new Error('Backlog task not found');
        if (input.title !== undefined) item.title = input.title;
        if (input.description !== undefined) item.description = input.description;
        if (input.priority !== undefined) item.priority = input.priority;
        if (input.labels !== undefined) item.labels = input.labels;
        if (input.pendingAttachments) {
          item.attachment_count = (item.attachment_count || 0) + input.pendingAttachments.length;
        }
        item.updated_at = new Date().toISOString();
        return Object.assign({}, item);
      },
      delete: async function (id) {
        backlogTasks = backlogTasks.filter(function (i) { return i.id !== id; });
      },
      reorder: async function (ids, movedId) {
        ids.forEach(function (id, index) {
          var item = backlogTasks.find(function (i) { return i.id === id; });
          if (item) item.position = index;
        });
        // A drag stamps the moved row's updated_at, as the repository does.
        var moved = movedId && ids.indexOf(movedId) !== -1
          ? backlogTasks.find(function (i) { return i.id === movedId; })
          : null;
        if (moved) moved.updated_at = new Date().toISOString();
      },
      bulkDelete: async function (ids) {
        backlogTasks = backlogTasks.filter(function (i) { return ids.indexOf(i.id) === -1; });
      },
      promote: async function (input) {
        var createdTasks = [];
        input.backlogTaskIds.forEach(function (itemId) {
          var item = backlogTasks.find(function (i) { return i.id === itemId; });
          if (!item) return;
          var maxPos = tasks.reduce(function (max, t) { return t.swimlane_id === input.targetSwimlaneId ? Math.max(max, t.position) : max; }, -1);
          var task = {
            id: 'task-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
            display_id: nextDisplayId++,
            title: item.title,
            description: item.description,
            swimlane_id: input.targetSwimlaneId,
            position: maxPos + 1,
            agent: null,
            session_id: null,
            worktree_path: null,
            worktree_folder: null,
            worktree_skip_reason: null,
            branch_name: null,
            pushed_branch: null,
            pr_number: null,
            pr_url: null,
            pr_state: null,
            pr_merge_readiness: null,
            pr_head_sha: null,
            pr_head_branch: null,
            pr_head_repository: null,
            pr_maintainer_can_push: null,
            pr_head_local_sha: null,
            external_id: item.external_id || null,
            external_source: item.external_source || null,
            external_url: item.external_url || null,
            base_branch: null,
            resolved_base_branch: null,
            use_worktree: null,
            labels: item.labels || [],
            priority: item.priority || 0,
            agent_override: null,
            model_override: null,
            effort_override: null,
            permission_mode: null,
            auto_command: null,
            profile_id: null,
            // A promoted item has never been through the run-mode dialog, so it
            // lands on the same default TaskRepository.create would write. Left
            // undefined, the task-detail dialog would seed `runMode` from a
            // missing field and neither radio would render checked.
            run_mode: 'column_settings',
            attachment_count: 0,
            archived_at: null,
            detail_view_state: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          tasks.push(task);
          createdTasks.push(task);
          backlogTasks = backlogTasks.filter(function (i) { return i.id !== itemId; });
        });
        return createdTasks;
      },
      // The mock holds one task list, so the project id the desktop routes by
      // (the Agent Monitor names a task's own project) does not pick a list. It is
      // recorded, in call order, to window.__mockDemoteCalls as
      // { taskId, projectId } (`undefined` normalized to null, as tasks.move does
      // with __mockMoveProjectIds), so a spec can assert which project a demote was
      // stamped for and that a cancelled confirm made no call at all.
      demote: async function (input, projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockDemoteCalls) window.__mockDemoteCalls = [];
          window.__mockDemoteCalls.push({
            taskId: input.taskId,
            projectId: projectId === undefined ? null : projectId,
          });
        }
        var task = tasks.find(function (t) { return t.id === input.taskId; });
        if (!task) throw new Error('Task not found');
        var maxPos = backlogTasks.reduce(function (max, item) { return Math.max(max, item.position); }, -1);
        var item = {
          id: 'backlog-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
          title: task.title,
          description: task.description,
          priority: input.priority != null ? input.priority : (task.priority || 0),
          labels: input.labels != null ? input.labels : (task.labels || []),
          position: maxPos + 1,
          assignee: null,
          due_date: null,
          item_type: null,
          external_id: task.external_id || null,
          external_source: task.external_source || null,
          external_url: task.external_url || null,
          sync_status: null,
          external_metadata: null,
          attachment_count: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        backlogTasks.push(item);
        tasks = tasks.filter(function (t) { return t.id !== input.taskId; });
        return item;
      },
      renameLabel: async function (oldName, newName) {
        // Backlog items, board tasks and Done cards, as main's handler does. A new
        // array each time: the renderer may hold the old one, which IPC would have copied.
        var count = 0;
        backlogTasks.concat(tasks.filter(belongsToCurrentProject), visibleArchivedTasks()).forEach(function (item) {
          var labels = item.labels || [];
          if (labels.indexOf(oldName) === -1) return;
          item.labels = Array.from(new Set(labels.map(function (label) { return label === oldName ? newName : label; })));
          count++;
        });
        return count;
      },
      deleteLabel: async function (name) {
        // Backlog items, board tasks and Done cards, as main's handler does.
        var count = 0;
        backlogTasks.concat(tasks.filter(belongsToCurrentProject), visibleArchivedTasks()).forEach(function (item) {
          var labels = item.labels || [];
          if (labels.indexOf(name) === -1) return;
          item.labels = labels.filter(function (label) { return label !== name; });
          count++;
        });
        return count;
      },
      remapPriorities: async function (mapping) {
        // Backlog items and board tasks both, as main's handler does.
        var count = 0;
        backlogTasks.concat(tasks).forEach(function (item) {
          var newPriority = mapping[item.priority];
          if (newPriority !== undefined && newPriority !== item.priority) {
            item.priority = newPriority;
            count++;
          }
        });
        return count;
      },
      onChangedByAgent: function (callback) {
        // Capture the callback so tests can simulate the main-process broadcast
        // via window.__mockFireBacklogChangedByAgent(projectId).
        if (typeof window !== 'undefined') {
          if (!window.__mockBacklogChangedListeners) {
            window.__mockBacklogChangedListeners = [];
          }
          window.__mockBacklogChangedListeners.push(callback);
          if (!window.__mockFireBacklogChangedByAgent) {
            window.__mockFireBacklogChangedByAgent = function (projectId) {
              var listeners = (window.__mockBacklogChangedListeners || []).slice();
              for (var i = 0; i < listeners.length; i++) {
                listeners[i](projectId);
              }
            };
          }
        }
        return function () {
          if (typeof window === 'undefined') return;
          var listeners = window.__mockBacklogChangedListeners || [];
          var listenerIndex = listeners.indexOf(callback);
          if (listenerIndex >= 0) listeners.splice(listenerIndex, 1);
        };
      },
      onLabelColorsChanged: function (callback) {
        // Tests can fire this via window.__mockFireLabelColorsChanged().
        if (!window.__mockLabelColorsChangedListeners) window.__mockLabelColorsChangedListeners = [];
        window.__mockLabelColorsChangedListeners.push(callback);
        if (!window.__mockFireLabelColorsChanged) {
          window.__mockFireLabelColorsChanged = function () {
            var listeners = (window.__mockLabelColorsChangedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](); }
          };
        }
        return function () {
          var listeners = window.__mockLabelColorsChangedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      importCheckCli: async function (source, repository) {
        // Tests seed window.__mockImportCheckCli with a result object (or a map of
        // source -> result, or of repository -> result for a source that can go
        // missing) to show the dialog's error banner, or with
        // function (source, repository) { return {...}; } to answer per saved
        // source (a per-site provider, Jira, is checked against its repository).
        var checkPreset = (typeof window !== 'undefined' && window.__mockImportCheckCli) || null;
        if (typeof checkPreset === 'function') {
          var answer = checkPreset(source, repository);
          if (answer) return answer;
        } else {
          if (checkPreset && typeof checkPreset.available === 'boolean') return checkPreset;
          if (checkPreset && repository && checkPreset[repository]) return checkPreset[repository];
          if (checkPreset && checkPreset[source]) return checkPreset[source];
        }
        return { available: true, authenticated: true };
      },
      importGetCached: async function (input) {
        // Instant, no-network cache read. Tests seed window.__mockImportCached with
        // { issues: [...] } (or an array), and can read window.__mockImportGetCachedCallCount
        // / window.__mockImportGetCachedLastArgs.
        if (typeof window !== 'undefined') {
          window.__mockImportGetCachedCallCount = (window.__mockImportGetCachedCallCount || 0) + 1;
          window.__mockImportGetCachedLastArgs = input;
        }
        // Forced failure, so a test can prove a cache-read error is non-fatal and the
        // reconcile still populates the dialog.
        if (typeof window !== 'undefined' && window.__mockImportGetCachedFailUntilCleared) {
          throw new Error('Mock import cache read failure');
        }
        var cached = (typeof window !== 'undefined' && window.__mockImportCached) || null;
        if (Array.isArray(cached)) return { issues: cached };
        if (cached && Array.isArray(cached.issues)) return { issues: cached.issues };
        return { issues: [] };
      },
      importReconcile: async function (input) {
        // Background reconcile. Tests read window.__mockImportReconcileCallCount /
        // window.__mockImportReconcileLastArgs and seed window.__mockImportReconcile
        // with { issues, added, updated, removed }.
        if (typeof window !== 'undefined') {
          window.__mockImportReconcileCallCount = (window.__mockImportReconcileCallCount || 0) + 1;
          window.__mockImportReconcileLastArgs = input;
          if (!window.__mockImportReconcileCallLog) window.__mockImportReconcileCallLog = [];
          window.__mockImportReconcileCallLog.push({ mode: input && input.mode });
        }
        // Persistent forced failure (StrictMode double-invoke safe, mirrors the old
        // import-fetch flag): every call rejects until a test clears it.
        if (typeof window !== 'undefined' && window.__mockImportReconcileFailUntilCleared) {
          throw new Error('Mock import reconcile failure');
        }
        // Optional delay so a test can observe the cached paint before the reconcile
        // resolves, and assert the fetchSequenceRef supersession.
        var delayMs = (typeof window !== 'undefined' && window.__mockImportReconcileDelayMs) || 0;
        if (delayMs > 0) {
          await new Promise(function (resolve) { setTimeout(resolve, delayMs); });
        }
        var byMode = (typeof window !== 'undefined' && window.__mockImportReconcileByMode) || null;
        if (byMode) {
          var modeKey = (input && input.mode) || 'incremental';
          if (byMode[modeKey]) return byMode[modeKey];
        }
        var preset = (typeof window !== 'undefined' && window.__mockImportReconcile) || null;
        if (preset) {
          if (Array.isArray(preset)) return { issues: preset, added: 0, updated: 0, removed: 0 };
          return {
            // Pass `issues` through verbatim (including a malformed null) so a test
            // can exercise the dialog's error path.
            issues: ('issues' in preset) ? preset.issues : [],
            added: preset.added || 0,
            updated: preset.updated || 0,
            removed: preset.removed || 0,
          };
        }
        return { issues: [], added: 0, updated: 0, removed: 0 };
      },
      importExecute: async function (input) {
        // Capture the last call argument so tests can inspect the payload.
        if (typeof window !== 'undefined') {
          window.__lastImportExecuteInput = input;
        }
        var preset = (typeof window !== 'undefined' && window.__mockImportExecutePreset) || null;
        if (preset) return preset;
        return { imported: 0, skippedDuplicates: 0, skippedAttachments: 0, items: [] };
      },
      importSourcesList: async function () {
        var preset = (typeof window !== 'undefined' && window.__mockImportSourcesPreset) || null;
        if (preset) return preset;
        return [];
      },
      importSourcesAdd: async function (input) {
        // Tests read window.__mockImportSourcesAddCalls (and the last input as
        // window.__lastImportSourcesAddInput), and seed
        // window.__mockImportSourcesAddError with the message to refuse the add
        // with, exactly as the UI should receive it (a spec that wants the
        // decoration Electron adds to a rejection from main writes it itself).
        if (typeof window !== 'undefined') {
          if (!window.__mockImportSourcesAddCalls) window.__mockImportSourcesAddCalls = [];
          window.__mockImportSourcesAddCalls.push(input);
          window.__lastImportSourcesAddInput = input;
          if (window.__mockImportSourcesAddError) throw new Error(window.__mockImportSourcesAddError);
          // Like main, adding a folder that is already saved answers the saved source
          // (same id) instead of a new one. Reads window.__mockImportSourcesPreset.
          var savedSources = Array.isArray(window.__mockImportSourcesPreset) ? window.__mockImportSourcesPreset : [];
          var alreadySaved = savedSources.find(function (saved) {
            return saved.source === input.source && saved.repository === input.url;
          });
          if (alreadySaved) return alreadySaved;
        }
        var added = {
          id: 'import-src-' + Date.now(),
          source: input.source,
          // A named source (Script) keeps its typed name, as main's store does.
          label: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 100) : input.url,
          repository: input.url,
          url: input.url,
          createdAt: new Date().toISOString(),
        };
        if (typeof input.taskLabel === 'string' && input.taskLabel.trim()) added.taskLabel = input.taskLabel.trim();
        // Kept so an update of a source this mock added finds it, as main's store would.
        if (typeof window !== 'undefined') {
          if (!window.__mockImportSourcesAdded) window.__mockImportSourcesAdded = [];
          window.__mockImportSourcesAdded.push(added);
        }
        return added;
      },
      importSourcesUpdate: async function (input) {
        // Tests read window.__mockImportSourcesUpdateCalls. Like main, the saved
        // source (in window.__mockImportSourcesPreset, or one this mock added) takes
        // the new Label, blank clears it, and an id no source has is refused.
        var saved = null;
        if (typeof window !== 'undefined') {
          if (!window.__mockImportSourcesUpdateCalls) window.__mockImportSourcesUpdateCalls = [];
          window.__mockImportSourcesUpdateCalls.push(input);
          var presetSources = Array.isArray(window.__mockImportSourcesPreset) ? window.__mockImportSourcesPreset : [];
          var addedSources = Array.isArray(window.__mockImportSourcesAdded) ? window.__mockImportSourcesAdded : [];
          saved = presetSources.concat(addedSources).find(function (candidate) { return candidate.id === input.id; }) || null;
        }
        if (!saved) throw new Error('That source is no longer saved.');
        var trimmedLabel = typeof input.taskLabel === 'string' ? input.taskLabel.trim() : '';
        if (trimmedLabel) saved.taskLabel = trimmedLabel;
        else delete saved.taskLabel;
        if (typeof input.name === 'string' && input.name.trim()) saved.label = input.name.trim().slice(0, 100);
        return Object.assign({}, saved);
      },
      importSourcesRemove: async function (id) {
        // Tests read window.__mockImportSourcesRemoved.
        if (typeof window !== 'undefined') {
          if (!window.__mockImportSourcesRemoved) window.__mockImportSourcesRemoved = [];
          window.__mockImportSourcesRemoved.push(id);
          if (window.__mockImportSourcesRemoveError) throw new Error(window.__mockImportSourcesRemoveError);
        }
      },
      jira: {
        // Sign in with Atlassian reads window.__mockJiraPreset too: signInAvailable (default false,
        // as in a build with no JIRA_OAUTH_CLIENT_ID) and signInResult. With no signInResult,
        // signIn waits until cancelSignIn, the way the real one waits on the browser.
        authStatus: async function (target) {
          // A test can hold or fail a check with
          // window.__mockJiraAuthStatusHook = function (target) { return promise | undefined; }.
          // A returned promise is awaited, so it can resolve late or reject.
          var statusHook = typeof window !== 'undefined' && window.__mockJiraAuthStatusHook;
          if (typeof statusHook === 'function') {
            var heldStatus = statusHook(target);
            if (heldStatus) await heldStatus;
          }
          return Object.assign(
            { signInAvailable: mockBoardAuth.jiraPreset().signInAvailable === true },
            mockBoardAuth.jiraStatus(target),
          );
        },
        signIn: async function (input) {
          if (typeof window !== 'undefined') {
            window.__mockJiraSignInCallCount = (window.__mockJiraSignInCallCount || 0) + 1;
            window.__lastJiraSignInInput = input;
          }
          var result = mockBoardAuth.jiraPreset().signInResult;
          if (result) {
            if (result.ok) {
              var signedInHost = mockBoardAuth.jiraHost(input && input.site);
              mockBoardAuth.jiraSites[signedInHost] = { method: 'oauth', account: result.account };
            }
            return result;
          }
          return new Promise(function (resolve) {
            mockBoardAuth.jiraPendingSignIn = resolve;
          });
        },
        reopenSignIn: async function () {
          if (typeof window !== 'undefined') {
            window.__mockJiraReopenCount = (window.__mockJiraReopenCount || 0) + 1;
          }
        },
        cancelSignIn: async function () {
          // Counts every call the dialog sends, whether or not a sign-in still waits.
          if (typeof window !== 'undefined') {
            window.__mockJiraCancelSignInCount = (window.__mockJiraCancelSignInCount || 0) + 1;
          }
          var resolve = mockBoardAuth.jiraPendingSignIn;
          mockBoardAuth.jiraPendingSignIn = null;
          if (resolve) resolve({ ok: false, cancelled: true });
        },
        detectSite: async function (siteOrUrl) {
          // A test can watch or hold a detection with
          // window.__mockJiraDetectSiteHook = function (siteOrUrl) { return promise | undefined; }.
          // A returned promise is awaited, so it can resolve late or reject.
          var detectHook = typeof window !== 'undefined' && window.__mockJiraDetectSiteHook;
          if (typeof detectHook === 'function') {
            var held = detectHook(siteOrUrl);
            if (held) await held;
          }
          var host = mockBoardAuth.jiraHost(siteOrUrl);
          var deployment = mockBoardAuth.jiraDeployment(host);
          // A typed http:// is kept for Data Center and dropped for Cloud, as normalizeSiteBase does.
          var scheme = deployment === 'datacenter' && /^http:\/\//i.test(String(siteOrUrl).trim()) ? 'http://' : 'https://';
          return { site: scheme + host, deployment: deployment };
        },
        connect: async function (input) {
          if (typeof window !== 'undefined') window.__lastJiraConnectInput = input;
          // A test can hold a Connect with
          // window.__mockJiraConnectHook = function (input) { return promise | undefined; }.
          // A returned promise is awaited before the result is computed, so the test decides when it lands.
          var connectHook = typeof window !== 'undefined' && window.__mockJiraConnectHook;
          if (typeof connectHook === 'function') {
            var heldConnect = connectHook(input);
            if (heldConnect) await heldConnect;
          }
          var preset = mockBoardAuth.jiraPreset();
          var host = mockBoardAuth.jiraHost(input && input.site);
          if (preset.connectResult) return preset.connectResult;
          var secret = input && typeof input.secret === 'string' ? input.secret.trim() : '';
          if (!host || !secret) return { ok: false, code: 'invalid' };
          if (preset.rejectSecret && secret === preset.rejectSecret) return { ok: false, code: 'rejected', site: host };
          var account = input.method === 'api-token' ? input.email : input.method === 'password' ? input.username : 'mock-user';
          mockBoardAuth.jiraSites[host] = { method: input.method, email: input.email, username: input.username, account: account };
          return { ok: true, site: host, account: account };
        },
      },
      asana: (function () {
        // Stateful mock. Tests can override via window.__mockAsanaPreset;
        // preset values are read on every call so tests can inject after
        // the mock loads (addInitScript runs before, page.evaluate after).
        const state = mockBoardAuth.asana;
        function preset() {
          return (typeof window !== 'undefined' && window.__mockAsanaPreset) || {};
        }
        return {
          authStatus: async function () {
            const p = preset();
            if (p.state) Object.assign(state, p.state);
            return {
              connected: state.connected,
              email: state.email,
            };
          },
          setPat: async function (input) {
            const token = typeof input?.token === 'string' ? input.token.trim() : '';
            if (token.length === 0) {
              return { ok: false, error: 'Personal Access Token cannot be empty.' };
            }
            if (token.length < 30 || /\s/.test(token)) {
              return {
                ok: false,
                error: 'That does not look like an Asana Personal Access Token. Copy the full token from app.asana.com/0/my-apps.',
              };
            }
            const invalidToken = preset().invalidToken;
            if (invalidToken && token === invalidToken) {
              return { ok: false, error: 'Asana token validation failed (401): invalid token' };
            }
            state.connected = true;
            state.email = preset().email || 'mock-user@example.com';
            return { ok: true, email: state.email };
          },
          clearCredential: async function () {
            state.connected = false;
            state.email = undefined;
          },
        };
      })(),
      linear: (function () {
        // Stateful mock. Tests override via window.__mockLinearPreset, read on every
        // call: { state: { connected, kind, userName }, signInAvailable, invalidKey,
        // teams, listTeamsError, listTeamsRejects, signInResult }. With no signInResult, signIn waits
        // until cancelSignIn, the way the real one waits on the browser.
        // signInAvailable defaults to false, as in a build with no OAuth client id
        // (LINEAR_OAUTH_CLIENT_ID), so the web demo offers only what the app does.
        const state = { connected: false, kind: undefined, userName: undefined };
        let pendingSignIn = null;
        function preset() {
          return (typeof window !== 'undefined' && window.__mockLinearPreset) || {};
        }
        const defaultTeams = [
          { id: 'team-eng', key: 'ENG', name: 'Engineering', url: 'https://linear.app/acme/team/ENG/all' },
          { id: 'team-des', key: 'DES', name: 'Design', url: 'https://linear.app/acme/team/DES/all' },
        ];
        return {
          authStatus: async function () {
            const presetValues = preset();
            if (presetValues.state) Object.assign(state, presetValues.state);
            return {
              connected: state.connected,
              kind: state.kind,
              userName: state.userName,
              signInAvailable: presetValues.signInAvailable === true,
            };
          },
          setApiKey: async function (input) {
            const apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
            if (apiKey.length === 0) return { ok: false, error: 'Paste your API key.' };
            if (/\s/.test(apiKey)) return { ok: false, error: 'An API key has no spaces. Copy it again from Linear.' };
            if (preset().invalidKey && apiKey === preset().invalidKey) {
              return { ok: false, error: 'Authentication required, not authenticated' };
            }
            state.connected = true;
            state.kind = 'api_key';
            state.userName = 'Mock User';
            return { ok: true };
          },
          signIn: async function () {
            if (typeof window !== 'undefined') {
              window.__mockLinearSignInCallCount = (window.__mockLinearSignInCallCount || 0) + 1;
            }
            const result = preset().signInResult;
            if (result) {
              if (result.ok) {
                state.connected = true;
                state.kind = 'oauth';
                state.userName = 'Mock User';
              }
              return result;
            }
            return new Promise(function (resolve) {
              pendingSignIn = resolve;
            });
          },
          reopenSignIn: async function () {
            if (typeof window !== 'undefined') {
              window.__mockLinearReopenCount = (window.__mockLinearReopenCount || 0) + 1;
            }
          },
          cancelSignIn: async function () {
            // Counts every call the dialog sends, whether or not a sign-in still waits.
            if (typeof window !== 'undefined') {
              window.__mockLinearCancelSignInCount = (window.__mockLinearCancelSignInCount || 0) + 1;
            }
            if (pendingSignIn) {
              const resolve = pendingSignIn;
              pendingSignIn = null;
              resolve({ ok: false, cancelled: true });
            }
          },
          listTeams: async function () {
            const presetValues = preset();
            if (presetValues.listTeamsRejects) throw new Error(presetValues.listTeamsRejects);
            if (presetValues.listTeamsError) return { teams: [], error: presetValues.listTeamsError };
            return { teams: presetValues.teams || defaultTeams };
          },
        };
      })(),
      trello: (function () {
        // Stateful mock. Tests override via window.__mockTrelloPreset, read on every
        // call: { state: { connected, kind }, signInAvailable, invalidKey, invalidToken,
        // boards, listBoardsError, listBoardsRejects, connectRejects, openApprovalRejects,
        // authStatusRejects, signInResult }. Each *Rejects is a message that makes that method reject
        // (default off). signInAvailable defaults to false,
        // as in a build with no Kangentic Trello key (TRELLO_API_KEY), so the web demo
        // offers only what the app does. Trello's 401 text is "invalid key" / "invalid token".
        // With no signInResult, signIn waits until cancelSignIn, the way the real one waits on the browser.
        const state = { connected: false, kind: undefined };
        let pendingSignIn = null;
        function preset() {
          return (typeof window !== 'undefined' && window.__mockTrelloPreset) || {};
        }
        const defaultBoards = [
          { id: 'board-sprint', shortLink: 'AbC123xy', name: 'Sprint board', url: 'https://trello.com/b/AbC123xy/sprint-board', workspaceName: 'Acme Product' },
          { id: 'board-bugs', shortLink: 'DeF456zw', name: 'Bugs', url: 'https://trello.com/b/DeF456zw/bugs', workspaceName: 'Acme Product' },
          { id: 'board-launch', shortLink: 'GhI789uv', name: 'Launch checklist', url: 'https://trello.com/b/GhI789uv/launch-checklist', workspaceName: 'Marketing' },
        ];
        return {
          authStatus: async function () {
            const presetValues = preset();
            if (presetValues.authStatusRejects) throw new Error(presetValues.authStatusRejects);
            if (presetValues.state) Object.assign(state, presetValues.state);
            return {
              connected: state.connected,
              kind: state.kind,
              signInAvailable: presetValues.signInAvailable === true,
            };
          },
          connect: async function (input) {
            const presetValues = preset();
            if (presetValues.connectRejects) throw new Error(presetValues.connectRejects);
            const kind = input && input.kind === 'kangentic-key' ? 'kangentic-key' : 'own-key';
            // Mirrors the real handler: no Kangentic key in this build refuses that kind.
            if (kind === 'kangentic-key' && presetValues.signInAvailable !== true) {
              return { ok: false, error: 'This build has no Kangentic Trello key. Use your own API key.' };
            }
            const apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
            const token = typeof input?.token === 'string' ? input.token.trim() : '';
            if (kind === 'own-key' && apiKey.length === 0) return { ok: false, field: 'apiKey', error: 'Paste your API key.' };
            if (kind === 'own-key' && /\s/.test(apiKey)) return { ok: false, field: 'apiKey', error: 'A key or token has no spaces. Copy it again from Trello.' };
            if (token.length === 0) return { ok: false, field: 'token', error: 'Paste the token Trello shows.' };
            if (/\s/.test(token)) return { ok: false, field: 'token', error: 'A key or token has no spaces. Copy it again from Trello.' };
            if (kind === 'own-key' && presetValues.invalidKey && apiKey === presetValues.invalidKey) {
              return { ok: false, field: 'apiKey', error: 'invalid key' };
            }
            if (presetValues.invalidToken && token === presetValues.invalidToken) {
              return { ok: false, field: 'token', error: 'invalid token' };
            }
            state.connected = true;
            state.kind = kind;
            return { ok: true };
          },
          openApproval: async function (input) {
            const presetValues = preset();
            if (presetValues.openApprovalRejects) throw new Error(presetValues.openApprovalRejects);
            const approvalKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
            if (input && input.kind === 'own-key' && approvalKey.length === 0) throw new Error('Paste your API key.');
            if (typeof window !== 'undefined') {
              window.__mockTrelloApprovalCount = (window.__mockTrelloApprovalCount || 0) + 1;
            }
          },
          signIn: async function () {
            if (typeof window !== 'undefined') {
              window.__mockTrelloSignInCallCount = (window.__mockTrelloSignInCallCount || 0) + 1;
            }
            const result = preset().signInResult;
            if (result) {
              if (result.ok) {
                state.connected = true;
                state.kind = 'kangentic-key';
              }
              return result;
            }
            return new Promise(function (resolve) {
              pendingSignIn = resolve;
            });
          },
          reopenSignIn: async function () {
            if (typeof window !== 'undefined') {
              window.__mockTrelloReopenCount = (window.__mockTrelloReopenCount || 0) + 1;
            }
          },
          cancelSignIn: async function () {
            // Counts every call the dialog sends, whether or not a sign-in still waits.
            if (typeof window !== 'undefined') {
              window.__mockTrelloCancelSignInCount = (window.__mockTrelloCancelSignInCount || 0) + 1;
            }
            if (pendingSignIn) {
              const resolve = pendingSignIn;
              pendingSignIn = null;
              resolve({ ok: false, cancelled: true });
            }
          },
          listBoards: async function () {
            const presetValues = preset();
            if (presetValues.listBoardsRejects) throw new Error(presetValues.listBoardsRejects);
            if (presetValues.listBoardsError) return { boards: [], error: presetValues.listBoardsError };
            return { boards: presetValues.boards || defaultBoards };
          },
          clearCredential: async function () {
            state.connected = false;
            state.kind = undefined;
          },
        };
      })(),
      gitlab: (function () {
        // Stateful mock. Tests override via window.__mockGitLabPreset, read on every
        // call: { servers: { 'gitlab.com': { account, readOnly } }, notGitLab: [hosts],
        // unreachable: [hosts], rejectToken, rejectMessage, signInAvailable,
        // signInResult }. A host is GitLab unless listed. signInAvailable defaults to
        // false, as in a build with no OAuth client id (GITLAB_COM_OAUTH_CLIENT_ID),
        // so the web demo offers only what the app does. With no signInResult,
        // signIn waits until cancelSignIn, the way the real one waits on the browser.
        const connected = {};
        let pendingSignIn = null;
        function preset() {
          return (typeof window !== 'undefined' && window.__mockGitLabPreset) || {};
        }
        // The host (and any path prefix the preset names as a server) a server field, link or saved repository names.
        function hostOf(text) {
          var value = typeof text === 'string' ? text.trim() : '';
          if (value.indexOf('|') >= 0) value = value.slice(0, value.indexOf('|'));
          return value.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
        }
        function servers() {
          return Object.assign({}, preset().servers || {}, connected);
        }
        function isListed(list, host) {
          return Array.isArray(list) && list.indexOf(host) >= 0;
        }
        return {
          authStatus: async function (target) {
            // A test can hold or fail a check with
            // window.__mockGitLabAuthStatusHook = function (target) { return promise | undefined; }.
            // A returned promise is awaited, so it can resolve late or reject.
            var statusHook = typeof window !== 'undefined' && window.__mockGitLabAuthStatusHook;
            if (typeof statusHook === 'function') {
              var heldStatus = statusHook(target);
              if (heldStatus) await heldStatus;
            }
            var saved = servers();
            if (!target || !String(target).trim()) {
              return Object.keys(saved).length > 0 ? { connected: true } : { connected: false, reason: 'none' };
            }
            var host = hostOf(target);
            if (isListed(preset().notGitLab, host)) throw new Error(host + ' is not a GitLab instance.');
            if (isListed(preset().unreachable, host)) throw new Error("Couldn't reach " + host + '.');
            if (saved[host]) {
              return { connected: true, site: 'https://' + host, account: saved[host].account, readOnly: saved[host].readOnly === true, prefill: { site: host } };
            }
            return { connected: false, reason: 'none', site: 'https://' + host, prefill: { site: host } };
          },
          detectServer: async function (siteOrUrl) {
            var host = hostOf(siteOrUrl);
            if (!host) return { ok: false, code: 'invalid' };
            if (isListed(preset().notGitLab, host)) return { ok: false, code: 'not-gitlab', site: host };
            if (isListed(preset().unreachable, host)) return { ok: false, code: 'unreachable', site: host, detail: 'ENOTFOUND' };
            var isGitLabCom = host === 'gitlab.com';
            return { ok: true, site: 'https://' + host, isGitLabCom: isGitLabCom, signInAvailable: isGitLabCom && preset().signInAvailable === true };
          },
          connectToken: async function (input) {
            if (typeof window !== 'undefined') window.__lastGitLabConnectInput = input;
            var token = input && typeof input.token === 'string' ? input.token.trim() : '';
            var host = hostOf(input && input.site);
            if (!host || !token) return { ok: false, code: 'invalid' };
            if (isListed(preset().notGitLab, host)) return { ok: false, code: 'not-gitlab', site: host };
            if (preset().rejectToken && token === preset().rejectToken) {
              return { ok: false, code: 'rejected', site: host, message: preset().rejectMessage || '401 Unauthorized' };
            }
            connected[host] = { account: 'mock-user' };
            return { ok: true, site: host, account: 'mock-user' };
          },
          signIn: async function (site) {
            var presetValues = preset();
            if (presetValues.signInResult) {
              if (presetValues.signInResult.ok) connected[hostOf(site)] = { account: presetValues.signInResult.account || 'mock-user' };
              return presetValues.signInResult;
            }
            return new Promise(function (resolve) {
              pendingSignIn = resolve;
            });
          },
          reopenSignIn: async function () {
            if (typeof window !== 'undefined') window.__mockGitLabReopenCount = (window.__mockGitLabReopenCount || 0) + 1;
          },
          cancelSignIn: async function () {
            if (pendingSignIn) {
              pendingSignIn({ ok: false, code: 'cancelled' });
              pendingSignIn = null;
            }
          },
        };
      })(),
      bitbucket: (function () {
        // Stateful mock. Tests override via window.__mockBitbucketPreset, read on every
        // call: { servers: { 'bitbucket.org': { account } }, notBitbucket: [hosts],
        // unreachable: [hosts], rejectToken, rejectMessage, signInAvailable,
        // signInResult }. bitbucket.org is Cloud and any other host Data Center,
        // unless listed. signInAvailable defaults to false, as in a build with no
        // OAuth consumer key (BITBUCKET_OAUTH_CLIENT_ID). With no signInResult,
        // signIn waits until cancelSignIn, the way the real one waits on the browser.
        const connected = {};
        let pendingSignIn = null;
        function preset() {
          return (typeof window !== 'undefined' && window.__mockBitbucketPreset) || {};
        }
        function hostOf(text) {
          var value = typeof text === 'string' ? text.trim() : '';
          if (value.indexOf('|') >= 0) value = value.slice(0, value.indexOf('|'));
          return value.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase().replace(/^www\./, '');
        }
        function servers() {
          return Object.assign({}, preset().servers || {}, connected);
        }
        function isListed(list, host) {
          return Array.isArray(list) && list.indexOf(host) >= 0;
        }
        function deploymentOf(host) {
          return host === 'bitbucket.org' ? 'cloud' : 'datacenter';
        }
        return {
          authStatus: async function (target) {
            var saved = servers();
            if (!target || !String(target).trim()) {
              return Object.keys(saved).length > 0 ? { connected: true } : { connected: false, reason: 'none' };
            }
            var host = hostOf(target);
            if (isListed(preset().notBitbucket, host)) throw new Error(host + ' is not a Bitbucket server.');
            if (isListed(preset().unreachable, host)) throw new Error("Couldn't reach " + host + '.');
            if (saved[host]) {
              return { connected: true, site: 'https://' + host, deployment: deploymentOf(host), account: saved[host].account, prefill: { site: host } };
            }
            return { connected: false, reason: 'none', site: 'https://' + host, deployment: deploymentOf(host), prefill: { site: host } };
          },
          detectServer: async function (siteOrUrl) {
            var host = hostOf(siteOrUrl);
            if (!host) return { ok: false, code: 'invalid' };
            if (isListed(preset().notBitbucket, host)) return { ok: false, code: 'not-bitbucket', site: host };
            if (isListed(preset().unreachable, host)) return { ok: false, code: 'unreachable', site: host, detail: 'ENOTFOUND' };
            var deployment = deploymentOf(host);
            return { ok: true, site: 'https://' + host, deployment: deployment, signInAvailable: deployment === 'cloud' && preset().signInAvailable === true };
          },
          connectToken: async function (input) {
            if (typeof window !== 'undefined') window.__lastBitbucketConnectInput = input;
            var token = input && typeof input.token === 'string' ? input.token.trim() : '';
            var host = hostOf(input && input.site);
            if (!host || !token) return { ok: false, code: 'invalid' };
            if (isListed(preset().notBitbucket, host)) return { ok: false, code: 'not-bitbucket', site: host };
            if (deploymentOf(host) === 'cloud' && !(input.email && String(input.email).trim())) return { ok: false, code: 'invalid', site: host };
            if (preset().rejectToken && token === preset().rejectToken) {
              return { ok: false, code: 'rejected', site: host, message: preset().rejectMessage || 'Unauthorized' };
            }
            connected[host] = { account: 'mock-user' };
            return { ok: true, site: host, account: 'mock-user' };
          },
          signIn: async function () {
            var presetValues = preset();
            if (presetValues.signInResult) {
              if (presetValues.signInResult.ok) connected['bitbucket.org'] = { account: presetValues.signInResult.account || 'mock-user' };
              return presetValues.signInResult;
            }
            return new Promise(function (resolve) {
              pendingSignIn = resolve;
            });
          },
          reopenSignIn: async function () {
            if (typeof window !== 'undefined') window.__mockBitbucketReopenCount = (window.__mockBitbucketReopenCount || 0) + 1;
          },
          cancelSignIn: async function () {
            if (pendingSignIn) {
              pendingSignIn({ ok: false, code: 'cancelled' });
              pendingSignIn = null;
            }
          },
        };
      })(),
    },

    // SSH hosts mock (#913). Stateful: an added host persists into listHosts() for the rest
    // of the test. Escape hatches for specs:
    //   - window.__mockSshHosts: overrides listHosts()'s return value
    //   - window.__mockSshClient: overrides detectClient()'s result
    //   - window.__mockSshForgetClient(): drops the answer detectClient() has kept, so the next call reads
    //     __mockSshClient again
    //   - window.__mockSshProbeError / __mockSshAddError / __mockSshFolderError / __mockSshListError: a
    //     string that makes that call reject with it, to drive the error shapes
    //   - window.__mockSshProbeGate: a promise probeHostKey() awaits before it answers
    //   - window.__mockSshFolders: { [path]: { exists, isGitRepo } } consulted by probeRemoteFolder
    //   - window.__mockFireSshHostsChanged(): fires the push the main process sends on a state change
    //   - window.__mockSeedSshHosts(statuses): starts the stateful list from hosts that already exist, each an
    //     SshHostStatus. Unlike __mockSshHosts, which answers listHosts() verbatim and so ignores every later
    //     edit, a seeded host is edited, reconnected and removed like one that was added, and its project
    //     count is read from the project table.
    ssh: (function () {
      var hosts = [];
      // A removed host keeps its id and address, and its projects are hidden, not deleted (main's tombstone):
      // adding the same address again brings them back.
      var removedHosts = [];
      var hiddenProjects = [];
      var listeners = [];
      var counter = 0;
      // The last answer detectClient() gave, as main caches its `ssh -V` check.
      var cachedClient = null;
      // Forget that answer, so the one a spec left behind never reaches the next spec on the same page.
      if (typeof window !== 'undefined') window.__mockSshForgetClient = function () { cachedClient = null; };
      function fire() { listeners.slice().forEach(function (listener) { listener(); }); }
      if (typeof window !== 'undefined') window.__mockFireSshHostsChanged = fire;
      // Forget the removed hosts and their hidden projects, so a spec that adds an address again starts clean.
      if (typeof window !== 'undefined') window.__mockSshForgetRemoved = function () { removedHosts = []; hiddenProjects = []; };
      // Hosts that exist before the app starts, copied so a caller's own objects are never edited in place.
      if (typeof window !== 'undefined') {
        window.__mockSeedSshHosts = function (statuses) {
          hosts = statuses.map(function (status) {
            return Object.assign({}, status, { host: Object.assign({}, status.host) });
          });
        };
      }
      function win() { return typeof window !== 'undefined' ? window : {}; }
      // Main counts the projects on each host from the project table on every answer it gives,
      // a list or a change's return, so a status the mock hands out does too.
      function withProjectCount(status) {
        if (!status) return status;
        var count = projects.filter(function (project) { return project.remote && project.remote.hostId === status.host.id; }).length;
        return Object.assign({}, status, { projectCount: count });
      }
      return {
        // Main keeps its first check and answers from it until a caller passes `refresh`.
        detectClient: async function (options) {
          if (cachedClient === null || (options && options.refresh === true)) {
            cachedClient = win().__mockSshClient || { found: true, version: 'OpenSSH_9.6p1', error: null };
          }
          return cachedClient;
        },
        listHosts: async function () {
          if (win().__mockSshListError) throw new Error(win().__mockSshListError);
          if (win().__mockSshHosts) return win().__mockSshHosts;
          return hosts.map(withProjectCount);
        },
        // window.__mockSshConfigHosts: the named hosts in the user's ~/.ssh/config, [{ alias, hostName, user }].
        listConfigHosts: async function () {
          return win().__mockSshConfigHosts || [
            { alias: 'build-box', hostName: 'build.example.test', user: 'dev' },
            { alias: 'gpu-rig', hostName: null, user: null },
            { alias: 'staging', hostName: 'stage.example.test', user: 'deploy' },
          ];
        },
        probeHostKey: async function (destination) {
          // A promise a spec holds open, so it can act while the probe is still in flight.
          if (win().__mockSshProbeGate) await win().__mockSshProbeGate;
          if (win().__mockSshProbeError) throw new Error(win().__mockSshProbeError);
          if (win().__mockSshProbeResult) return win().__mockSshProbeResult;
          return { hostname: String(destination).split('@').pop(), port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:mockFingerprintForTestsOnly000000000000000' };
        },
        addHost: async function (input) {
          if (win().__mockSshAddError) throw new Error(win().__mockSshAddError);
          // The same address as a removed host: that host comes back under its old id, with its projects.
          var removed = removedHosts.filter(function (candidate) { return candidate.destination === input.destination; })[0];
          var hostId;
          if (removed) {
            hostId = removed.id;
            removedHosts = removedHosts.filter(function (candidate) { return candidate.id !== hostId; });
            var returning = hiddenProjects.filter(function (project) { return project.remote && project.remote.hostId === hostId; });
            hiddenProjects = hiddenProjects.filter(function (project) { return !(project.remote && project.remote.hostId === hostId); });
            projects = projects.concat(returning);
          } else {
            counter += 1;
            hostId = 'mock-ssh-host-' + counter;
          }
          var status = {
            host: {
              id: hostId,
              name: input.name,
              destination: input.destination,
              key_path: input.signIn.method === 'config' ? null : '/mock/ssh/key',
              key_created: input.signIn.method === 'create-key',
              created_at: new Date().toISOString(),
              removed_at: null,
              reveal_pending: false,
            },
            state: 'connected',
            detail: null,
            since: new Date().toISOString(),
            projectCount: 0,
          };
          hosts = hosts.concat([status]);
          fire();
          // A host that comes back brings its projects with it, so its count is theirs.
          return withProjectCount(status);
        },
        removeHost: async function (hostId) {
          var gone = hosts.filter(function (status) { return status.host.id === hostId; })[0];
          hosts = hosts.filter(function (status) { return status.host.id !== hostId; });
          if (gone) removedHosts = removedHosts.concat([{ id: hostId, destination: gone.host.destination }]);
          // Main hides the host's projects and deletes nothing: they come back with the host.
          hiddenProjects = hiddenProjects.concat(projects.filter(function (project) { return project.remote && project.remote.hostId === hostId; }));
          projects = projects.filter(function (project) { return !(project.remote && project.remote.hostId === hostId); });
          fire();
        },
        // Clear data: Kangentic's own data for the host's projects is deleted, the host stays.
        // window.__mockClearHostDataFoldersLeft = [{ path, reported }]: project folders main could not remove, answered once.
        clearHostData: async function (hostId) {
          projects = projects.filter(function (project) { return !(project.remote && project.remote.hostId === hostId); });
          fire();
          var foldersLeft = (typeof window !== 'undefined' && window.__mockClearHostDataFoldersLeft) || [];
          if (typeof window !== 'undefined') window.__mockClearHostDataFoldersLeft = null;
          return { foldersLeft: foldersLeft };
        },
        // window.__mockSshUpdateError: a string that makes updateHost() reject with it (a refused address, a failed sign-in).
        updateHost: async function (hostId, input) {
          if (win().__mockSshUpdateError) throw new Error(win().__mockSshUpdateError);
          var moved = hosts.filter(function (status) { return status.host.id === hostId; })[0];
          if (moved && input.destination !== moved.host.destination && !input.expectedFingerprint) {
            throw new Error('Show the new address\'s key before saving it.');
          }
          hosts = hosts.map(function (status) {
            if (status.host.id !== hostId) return status;
            var signIn = input.signIn;
            var changed = { name: input.name, destination: input.destination };
            if (signIn) {
              changed.key_path = signIn.method === 'config' ? null : '/mock/ssh/key';
              changed.key_created = signIn.method === 'create-key';
            }
            return Object.assign({}, status, { host: Object.assign({}, status.host, changed) });
          });
          fire();
          return withProjectCount(hosts.filter(function (status) { return status.host.id === hostId; })[0]);
        },
        reconnectHost: async function (hostId) {
          hosts = hosts.map(function (status) {
            return status.host.id === hostId ? Object.assign({}, status, { state: 'connected', detail: null, since: new Date().toISOString() }) : status;
          });
          fire();
          return withProjectCount(hosts.filter(function (status) { return status.host.id === hostId; })[0]);
        },
        // window.__mockSshKeyFileError: a string that makes checkKeyFile() reject with it (a passphrase, not a key).
        checkKeyFile: async function () {
          if (win().__mockSshKeyFileError) throw new Error(win().__mockSshKeyFileError);
        },
        // A host whose key changed: window.__mockSshProbeResult overrides what it presents now.
        // window.__mockSshChangedKeyError: a string that makes probeChangedKey() reject with it.
        probeChangedKey: async function (hostId) {
          if (win().__mockSshChangedKeyError) throw new Error(win().__mockSshChangedKeyError);
          if (win().__mockSshProbeResult) return win().__mockSshProbeResult;
          return {
            hostname: 'stage.example.com', port: 22, keyType: 'ssh-ed25519',
            fingerprint: 'SHA256:Zk3Qn8vL0t1mXq5bPcR7yHdE2uWf9aJsKoT4iVgN6xA',
            previousFingerprint: 'SHA256:b7Hc1nUe5oYw2DpQzR8kLm0XjVt3sAiG9fKq4NxE6yM',
          };
        },
        // window.__mockSshTrustError: a string that makes trustNewKey() reject with it.
        trustNewKey: async function (hostId, shownFingerprint) {
          if (win().__mockSshTrustError) throw new Error(win().__mockSshTrustError);
          win().__mockSshTrustedNewKey = { hostId: hostId, fingerprint: shownFingerprint };
          hosts = hosts.map(function (status) {
            return status.host.id === hostId ? Object.assign({}, status, { state: 'connected', detail: null, since: new Date().toISOString() }) : status;
          });
          fire();
          return withProjectCount(hosts.filter(function (status) { return status.host.id === hostId; })[0]);
        },
        // window.__mockSshHostProgram: overrides the answer; window.__mockSshHostProgramError: a string that rejects it.
        hostProgram: async function () {
          if (win().__mockSshHostProgramError) throw new Error(win().__mockSshHostProgramError);
          return win().__mockSshHostProgram || {
            version: '0.53.0',
            appVersion: '0.53.0',
            startedAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
            liveSessions: 2,
            installedVersions: ['0.53.0'],
          };
        },
        probeRemoteFolder: async function (hostId, folderPath) {
          if (win().__mockSshFolderError) throw new Error(win().__mockSshFolderError);
          var known = (win().__mockSshFolders || {})[folderPath];
          return { exists: known ? known.exists : true, path: folderPath, isGitRepo: known ? !!known.isGitRepo : true };
        },
        // window.__mockSshDirectories: { [absolute path]: [{ name, isGitRepo }] } the host holds; the default is a
        // small home with a code folder of two repositories. window.__mockSshFolderError makes the call reject.
        listDirectories: async function (hostId, directoryPath) {
          if (win().__mockSshFolderError) throw new Error(win().__mockSshFolderError);
          var home = '/home/dev';
          var tree = win().__mockSshDirectories || {
            '/home/dev': [{ name: 'code', isGitRepo: false }, { name: 'notes', isGitRepo: false }],
            '/home/dev/code': [{ name: 'api', isGitRepo: true }, { name: 'web', isGitRepo: true }],
          };
          var typed = String(directoryPath).trim();
          var resolved = typed === '~' ? home : typed.indexOf('~/') === 0 ? home + typed.slice(1) : typed;
          if (resolved.length > 1) resolved = resolved.replace(/\/+$/, '');
          var insideHome = resolved === home || resolved.indexOf(home + '/') === 0;
          if (!insideHome) return { path: resolved, insideHome: false, exists: false, entries: [], truncated: false };
          var entries = tree[resolved];
          // A folder its parent lists is there, with nothing in it, even when the tree gives it no entry of its own.
          var parentEntries = tree[resolved.slice(0, resolved.lastIndexOf('/')) || '/'] || [];
          var listedByParent = parentEntries.some(function (entry) { return entry.name === resolved.slice(resolved.lastIndexOf('/') + 1); });
          return { path: resolved, insideHome: true, exists: !!entries || listedByParent, entries: entries || [], truncated: false };
        },
        onHostsChanged: function (callback) {
          listeners.push(callback);
          return function () { listeners = listeners.filter(function (listener) { return listener !== callback; }); };
        },
      };
    })(),

    // Mobile bridge mock. Stateful (pairing a device persists into
    // listDevices() for the rest of the test), with escape hatches for
    // specs that need to drive the pairing flow's push events directly:
    //   - window.__mockMobileBridgeStatus: shallow-merged onto getStatus()'s result
    //   - window.__mockMobileDevices: overrides listDevices()'s return value
    //   - window.__mockFireMobilePairingSas(payload) / __mockFireMobilePairingEnded(payload) / __mockFireMobileStateChanged()
    //   - window.__mockStartPairingError: when set (to any value, an Error or a
    //     non-Error), the next startPairing() throws it once and clears the hook,
    //     so a spec can drive the tab's startPairing() rejection path
    //   - window.__mockCancelPairingCallCount: incremented on every cancelPairing()
    //     call, so a spec can assert the tab's unmount cleanup actually fired one
    //   - window.__mockCompleteMobilePairing(displayName): stands in for the
    //     desktop auto-enrolling on the phone's confirm frame. Production
    //     pairing is driven by a main-process PUSH (mobile:pairingConfirmed),
    //     not a renderer-initiated confirm call, so this seeds a device with
    //     the full every-verb grant and fires that push directly, exactly as
    //     MobileBridgeService does on a successful ceremony.
    mobile: (function () {
      var state = {
        enabled: false,
        secureStorageAvailable: true,
        identityFingerprint: null,
        relayUrl: '',
        devices: [],
        pairingInProgress: false,
      };
      var sasListeners = [];
      var pairingConfirmedListeners = [];
      var pairingEndedListeners = [];
      var stateChangedListeners = [];
      var terminalStreamsListeners = [];
      var mockDeviceCounter = 0;

      // Mirrors packages/protocol/src/capabilities/verbs.ts's CAPABILITY_VERBS -
      // pairing grants every verb, not a read-only subset. Hand-mirrored, so a
      // new verb is appended here too; tests/unit/mobile-capability-verbs-parity.test.ts
      // reads this literal as text and fails when it drifts from the protocol.
      var FULL_CAPABILITY_SET = [
        'read-stream', 'read-board', 'read-diff', 'send-user-message', 'move-task',
        'answer-permission-prompt', 'interactive-terminal', 'board-tool-read',
        'board-tool-write', 'register-push', 'start-session', 'pause-session',
        'command-terminal', 'upload-attachment',
      ];
      // Mirrors src/shared/mobile-bridge/mobile-permission-levels.ts's MOBILE_VIEW_VERBS; the parity test reads it as text.
      var VIEW_CAPABILITY_SET = ['read-stream', 'read-board', 'read-diff', 'board-tool-read', 'register-push'];

      // Mirrors levelForCapabilities: an exact preset set is that preset, any other set is custom.
      function levelForCapabilities(capabilities) {
        function sameSet(preset) {
          if (capabilities.length !== preset.length) return false;
          return preset.every(function (verb) { return capabilities.indexOf(verb) !== -1; });
        }
        if (sameSet(FULL_CAPABILITY_SET)) return 'full';
        if (sameSet(VIEW_CAPABILITY_SET)) return 'view';
        return 'custom';
      }

      // A seeded device that predates the level fields reads the way main reads
      // a legacy roster entry: its level follows its grant, and it is not the rig's.
      function withAccessFields(device) {
        return Object.assign({
          accessLevel: levelForCapabilities(device.capabilities || []),
          addedByDevRig: false,
        }, device);
      }

      if (typeof window !== 'undefined') {
        window.__mockFireMobilePairingSas = function (payload) {
          sasListeners.forEach(function (listener) { listener(payload); });
        };
        window.__mockFireMobilePairingEnded = function (payload) {
          // MobilePairingEndedPayload.kind is required (types.ts) and the tab
          // branches on it (only 'failed' surfaces a message) - a spec that
          // forgets to pass it would otherwise fail silently (no message ever
          // shows, easy to misread as "the feature is broken") instead of
          // loudly here.
          if (payload.kind !== 'cancelled' && payload.kind !== 'failed') {
            throw new Error('__mockFireMobilePairingEnded: payload.kind must be "cancelled" or "failed", got ' + JSON.stringify(payload.kind));
          }
          pairingEndedListeners.forEach(function (listener) { listener(payload); });
        };
        window.__mockFireMobileStateChanged = function () {
          stateChangedListeners.forEach(function (listener) { listener(); });
        };
        // Drives the panel-suspension sync (useMobileTerminalStreamsSync):
        // the sessions a phone streams the TERMINAL of, whose bottom-panel
        // tab is dropped. Also seeds getTerminalStreams below, matching
        // production where the push and the invoke read the same registry.
        window.__mockFireMobileTerminalStreamsChanged = function (sessionIds) {
          window.__mockMobileTerminalStreams = sessionIds;
          terminalStreamsListeners.forEach(function (listener) { listener(sessionIds); });
        };
        window.__mockCompleteMobilePairing = function (displayName) {
          mockDeviceCounter += 1;
          // deviceId is production's phone static-public-key hex (64 hex
          // chars), NOT an opaque label - formatKeyFingerprint() renders its
          // first 16 chars, so a non-hex mock id would render as garbled
          // text instead of a plausible fingerprint. Zero-padded so it stays
          // valid hex and unique per call.
          var deviceIdHex = ('0'.repeat(63) + mockDeviceCounter.toString(16)).slice(-64);
          var device = {
            deviceId: deviceIdHex,
            displayName: displayName || 'Paired Device',
            capabilities: FULL_CAPABILITY_SET.slice(),
            accessLevel: 'full',
            addedByDevRig: false,
            pairedAt: new Date().toISOString(),
            connectionState: 'connected',
            connectionStateSince: new Date().toISOString(),
          };
          state.devices.push(device);
          state.pairingInProgress = false;
          // Ordering mirrors production (mobile-bridge-service.ts's
          // 'confirmed' handler): emitStateChanged() fires BEFORE
          // 'pairingConfirmed', and it is stateChanged - not pairingConfirmed
          // - that the tab answers with a devices re-fetch.
          stateChangedListeners.forEach(function (listener) { listener(); });
          pairingConfirmedListeners.forEach(function (listener) {
            listener({ deviceId: device.deviceId, displayName: device.displayName });
          });
          return device;
        };
      }

      return {
        getStatus: async function () {
          var overrides = (typeof window !== 'undefined' && window.__mockMobileBridgeStatus) || {};
          return Object.assign({
            enabled: state.enabled,
            secureStorageAvailable: state.secureStorageAvailable,
            identityFingerprint: state.identityFingerprint,
            relayUrl: state.relayUrl,
            pairedDeviceCount: state.devices.length,
            pairingInProgress: state.pairingInProgress,
            // No live transport in the mock, so 'idle' (no sessions) unless
            // a spec overrides via window.__mockMobileBridgeStatus.
            relayState: 'idle',
          }, overrides);
        },
        startPairing: async function () {
          if (typeof window !== 'undefined' && '__mockStartPairingError' in window) {
            // One-shot: consumed so a later startPairing() in the same page succeeds.
            var pendingError = window.__mockStartPairingError;
            delete window.__mockStartPairingError;
            throw pendingError;
          }
          state.pairingInProgress = true;
          return {
            qrUri: 'kangentic-pair://mock',
            expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          };
        },
        cancelPairing: async function () {
          state.pairingInProgress = false;
          // Call-count tracker so a spec can assert the tab's unmount cleanup
          // actually invoked this (MobileDevicesTab.tsx's own-unmount-only
          // effect), not just that no error was thrown.
          if (typeof window !== 'undefined') {
            window.__mockCancelPairingCallCount = (window.__mockCancelPairingCallCount || 0) + 1;
          }
        },
        listDevices: async function () {
          var devices = (typeof window !== 'undefined' && window.__mockMobileDevices) || state.devices;
          return devices.map(withAccessFields);
        },
        revokeDevice: async function (deviceId) {
          state.devices = state.devices.filter(function (device) { return device.deviceId !== deviceId; });
        },
        renameDevice: async function (deviceId, displayName) {
          // Reassign to a NEW array (see setDeviceCapabilities below) - the
          // renderer's selector is reference-equality gated.
          state.devices = state.devices.map(function (device) {
            return device.deviceId === deviceId ? Object.assign({}, device, { displayName: displayName }) : device;
          });
        },
        setDeviceCapabilities: async function (deviceId, capabilities) {
          // Reassign to a NEW array (like revokeDevice's .filter above), not an
          // in-place mutation of the existing array/device objects: the
          // renderer's useMobileStore((state) => state.devices) selector is
          // reference-equality gated, so mutating devices in place while
          // keeping the same array reference would silently skip the
          // re-render even though loadDevices() re-fetched "fresh" data.
          state.devices = state.devices.map(function (device) {
            return device.deviceId === deviceId
              ? Object.assign({}, device, { capabilities: capabilities, accessLevel: levelForCapabilities(capabilities) })
              : device;
          });
        },
        // Tests can set window.__mockTestRelay = function (relayUrl) { ... }
        // to control the "Test connection" result; default is a reachable stub.
        // The default deliberately reports NEITHER a version nor a latency, so
        // it exercises the bare-verdict path a relay that answers /healthz with
        // {"status":"ok"} produces; a test wanting the fuller pill supplies both
        // through __mockTestRelay.
        testRelay: async function (relayUrl) {
          if (typeof window !== 'undefined' && typeof window.__mockTestRelay === 'function') {
            return window.__mockTestRelay(relayUrl);
          }
          return { reachable: true, version: null };
        },
        onPairingSas: function (callback) {
          sasListeners.push(callback);
          return function () {
            var index = sasListeners.indexOf(callback);
            if (index >= 0) sasListeners.splice(index, 1);
          };
        },
        onPairingConfirmed: function (callback) {
          pairingConfirmedListeners.push(callback);
          return function () {
            var index = pairingConfirmedListeners.indexOf(callback);
            if (index >= 0) pairingConfirmedListeners.splice(index, 1);
          };
        },
        onPairingEnded: function (callback) {
          pairingEndedListeners.push(callback);
          return function () {
            var index = pairingEndedListeners.indexOf(callback);
            if (index >= 0) pairingEndedListeners.splice(index, 1);
          };
        },
        onStateChanged: function (callback) {
          stateChangedListeners.push(callback);
          return function () {
            var index = stateChangedListeners.indexOf(callback);
            if (index >= 0) stateChangedListeners.splice(index, 1);
          };
        },
        getTerminalStreams: async function () {
          return (typeof window !== 'undefined' && window.__mockMobileTerminalStreams) || [];
        },
        onTerminalStreamsChanged: function (callback) {
          terminalStreamsListeners.push(callback);
          return function () {
            var index = terminalStreamsListeners.indexOf(callback);
            if (index >= 0) terminalStreamsListeners.splice(index, 1);
          };
        },
      };
    })(),

    boardConfig: {
      exists: async function () { return false; },
      export: async function () {},
      apply: async function (/* projectId */) { return []; },
      onChanged: function (callback) {
        // The push main sends when kangentic.json changes on disk. A demo scene
        // seeds the projectId through `window.__mockBoardConfigChanged` and this
        // fires it once, to a listener still registered, so the app raises its own
        // reconciliation dialog rather than the demo drawing one. The file
        // changes under a running app, so the push waits for a board lane, which
        // draws only once the config has loaded. Sent earlier, it could land
        // while skipBoardConfigConfirm still held its default, and the app then
        // applied the change with no dialog (1 boot in 80 when measured).
        if (window.__mockBoardConfigChanged && !window.__mockBoardConfigChangedFired) {
          var projectId = window.__mockBoardConfigChanged;
          var boardPoll = null;
          (function pushOnceBoardIsUp() {
            if (window.__mockBoardConfigChangedFired) return;
            if (document.querySelector('[data-swimlane-name]')) {
              window.__mockBoardConfigChangedFired = true;
              callback(projectId);
            } else {
              boardPoll = window.setTimeout(pushOnceBoardIsUp, 16);
            }
          })();
          return function () { window.clearTimeout(boardPoll); };
        }
        return noop;
      },
      // The project-open reconcile's warnings. The mock has no kangentic.json,
      // so nothing ever pushes. A spec seeds `window.__mockLastConfigWarnings`
      // (an array) and the renderer's fetch on a project becoming current reads
      // it, which is the path a launch restore takes.
      onWarnings: function (/* callback(projectId, warnings) */) { return noop; },
      getLastWarnings: async function (/* projectId */) {
        return Array.isArray(window.__mockLastConfigWarnings) ? window.__mockLastConfigWarnings.slice() : [];
      },
      onLocalApplied: function (/* callback(projectId) */) { return noop; },
      // `projectId` reads another project's board, as main's
      // boardConfig:getBoardProfiles does: seed it with
      // window.__mockBoardProfilesByProject = { [projectId]: BoardProfile[] }.
      // An unseeded other board has none.
      getBoardProfiles: async function (projectId) {
        // A snapshot AT CALL TIME, as the file main reads is.
        var payload = JSON.parse(JSON.stringify(mockBoardProfilesFor(projectId)));
        // Test hook: while window.__mockHoldBoardProfileReads is true, every read
        // waits for window.__mockReleaseBoardProfileReads(), which also ends the hold.
        if (window.__mockHoldBoardProfileReads) {
          return new Promise(function (resolve) {
            var releaseEarlier = window.__mockReleaseBoardProfileReads;
            window.__mockReleaseBoardProfileReads = function () {
              window.__mockHoldBoardProfileReads = false;
              window.__mockReleaseBoardProfileReads = undefined;
              if (releaseEarlier) releaseEarlier();
              resolve(payload);
            };
          });
        }
        return payload;
      },
      // window.__mockBoardProfilesSaveError makes the write reject, for a spec
      // covering the failure path. It throws BEFORE assigning, deliberately:
      // board-store's catch reloads via getBoardProfiles() before it toasts, so
      // the last good array has to survive or the spec fails on a second,
      // different error instead of the one under test.
      // `projectId` names the board the profiles belong to, as in main; omitted,
      // the open one.
      setBoardProfiles: async function (profiles, projectId) {
        if (window.__mockBoardProfilesSaveError) {
          throw new Error(String(window.__mockBoardProfilesSaveError));
        }
        if (projectId && projectId !== currentProjectId && !projects.some(function (project) { return project.id === projectId; })) {
          throw new Error('Project ' + projectId + ' is not registered');
        }
        mockSetBoardProfiles(projectId, profiles);
      },
      onBoardProfilesChanged: function (/* callback(projectId) */) { return noop; },
      getShortcuts: async function () { return []; },
      setShortcuts: async function (/* actions, target */) {},
      getPrompts: async function (projectPath) {
        return JSON.parse(JSON.stringify(mockPromptFilesFor(projectPath)));
      },
      // Every applied change is logged on window.__mockPromptChanges for a spec to read.
      // Set window.__mockPromptChangeRejects to a message and the write fails with it, as a
      // board file main could not write does; nothing is stored or logged then.
      applyPromptChange: async function (projectPath, change) {
        if (window.__mockPromptChangeRejects) throw new Error(window.__mockPromptChangeRejects);
        if (!window.__mockPromptChanges) window.__mockPromptChanges = [];
        window.__mockPromptChanges.push({ projectPath: projectPath, change: JSON.parse(JSON.stringify(change)) });
        return mockApplyPromptChange(projectPath, change);
      },
      onPromptsChanged: function (callback) {
        mockBoardPromptListeners.push(callback);
        return function () {
          const index = mockBoardPromptListeners.indexOf(callback);
          if (index >= 0) mockBoardPromptListeners.splice(index, 1);
        };
      },
      setDefaultBaseBranch: async function (/* branch */) {},
      setStopScript: async function (projectId, script) {
        // Main writes the board config file and overlays it at config:get, so a
        // spec reads what was saved from __mockStopScriptSaves, not config:set.
        if (!window.__mockStopScriptSaves) window.__mockStopScriptSaves = [];
        window.__mockStopScriptSaves.push(script);
        if (!window.__mockStopScriptSaveProjects) window.__mockStopScriptSaveProjects = [];
        window.__mockStopScriptSaveProjects.push(projectId);
        if (window.__mockStopScriptSaveError) throw new Error(window.__mockStopScriptSaveError);
        // A project the spec seeded per project keeps its own value, as main's
        // per-project board config file does; any other id writes the shared config.
        if (window.__mockStopScriptByProject && projectId in window.__mockStopScriptByProject) {
          window.__mockStopScriptByProject[projectId] = script || null;
          return;
        }
        config.git.stopScript = script || null;
      },
    },

    updater: {
      getStatus: async function () {
        return window.__mockUpdateStatus;
      },
      checkForUpdate: async function (reason) {
        // Records each call's reason ('manual' for a click, 'network' for the
        // online event) so a spec can tell the two apart.
        if (!window.__mockCheckForUpdateCalls) window.__mockCheckForUpdateCalls = [];
        window.__mockCheckForUpdateCalls.push(reason || 'manual');
      },
      installUpdate: async function () {
        // Record calls so UI tests can assert "Restart to update" wired
        // through to the IPC layer.
        if (!window.__mockInstallUpdateCalls) window.__mockInstallUpdateCalls = [];
        window.__mockInstallUpdateCalls.push(true);
        // A message here makes the call reject, as a failed IPC call does.
        if (window.__mockInstallUpdateError) throw new Error(window.__mockInstallUpdateError);
        // 'waiting' for a restart that waits for agents, as main answers.
        return window.__mockInstallUpdateAnswer || 'restarting';
      },
      cancelInstall: async function () {
        if (!window.__mockCancelInstallCalls) window.__mockCancelInstallCalls = [];
        window.__mockCancelInstallCalls.push(true);
      },
      getReleaseHistory: async function () {
        return window.__mockReleaseHistory;
      },
      onStatus: function (callback) {
        // Fired via `window.__mockFireUpdateStatus(status)`; the listener array
        // and the fire hook are installed eagerly at mock-bootstrap time (see
        // top of file), not lazily here.
        window.__mockUpdateStatusListeners.push(callback);
        return function () {
          var listeners = window.__mockUpdateStatusListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    },

    // The crash notice is taken once, like main's holder clears it. Arm it with
    // window.__mockCrashNoticePending = { kind: 'app' | 'window', crashedAt }
    // before load, or deliver one later with
    // window.__mockFireCrashNotice(notice), which arms it and pings onReady.
    crashNotice: {
      take: function () {
        var notice = window.__mockCrashNoticePending || null;
        window.__mockCrashNoticePending = null;
        return Promise.resolve(notice);
      },
      onReady: function (callback) {
        if (!window.__mockCrashNoticeListeners) window.__mockCrashNoticeListeners = [];
        window.__mockCrashNoticeListeners.push(callback);
        if (!window.__mockFireCrashNotice) {
          window.__mockFireCrashNotice = function (notice) {
            window.__mockCrashNoticePending = notice;
            var listeners = (window.__mockCrashNoticeListeners || []).slice();
            listeners.forEach(function (listener) { listener(); });
          };
        }
        return function () {
          var index = window.__mockCrashNoticeListeners.indexOf(callback);
          if (index >= 0) window.__mockCrashNoticeListeners.splice(index, 1);
        };
      },
    },

    // noticePending is consumed on read, like the real handler, so a spec
    // asserting the toast fires exactly once gets main's real behaviour.
    // Arm with window.__mockGpuNoticePending / __mockGpuSoftwareRendering
    // before load.
    gpuHealth: {
      readStatus: function () {
        // Test hook: simulate the invoke itself rejecting (a stale preload, a
        // handler throw). Set window.__mockGpuHealthReadStatusRejects = true
        // before load. App.tsx guards this call with .catch, so the only
        // observable effect should be "no toast, otherwise a normal boot".
        if (window.__mockGpuHealthReadStatusRejects === true) {
          return Promise.reject(new Error('mock gpuHealth.readStatus rejection'));
        }
        var noticePending = window.__mockGpuNoticePending === true;
        window.__mockGpuNoticePending = false;
        // __mockGpuWebglAvailable = false and __mockGpuWebglFeatureStatus
        // stand in for main's WebGL gate (gpu-health.ts); the defaults are a
        // working GPU.
        return Promise.resolve({
          softwareRendering: window.__mockGpuSoftwareRendering === true,
          webglAvailable: window.__mockGpuWebglAvailable !== false,
          webglFeatureStatus: window.__mockGpuWebglFeatureStatus || 'enabled',
          noticePending: noticePending,
        });
      },
      // The real handler saves the setting and restarts the app. The mock
      // cannot restart, so it records the request in
      // window.__mockGraphicsRestartRequests (a spec asserts on it) and applies
      // the same config write, which is what the relaunched app would read.
      // Set window.__mockGraphicsRestartRejects = true to simulate the restart
      // failing.
      setAccelerationAndRestart: function (enabled) {
        if (window.__mockGraphicsRestartRejects === true) {
          return Promise.reject(new Error('mock gpuHealth.setAccelerationAndRestart rejection'));
        }
        if (!Array.isArray(window.__mockGraphicsRestartRequests)) window.__mockGraphicsRestartRequests = [];
        window.__mockGraphicsRestartRequests.push(enabled);
        config = deepMerge(config, {
          graphicsAccelerationEnabled: enabled,
          graphicsAccelerationOffBy: enabled ? null : 'user',
        });
        // Test hook: hold this call pending instead of resolving it, so a spec
        // can drive a second confirm (a second click, a second Enter) while
        // the first is still in flight, the way restartInFlightRef's guard is
        // meant to be exercised. Set window.__mockGraphicsRestartHold = true
        // before the confirm; the promise resolves once the spec calls the
        // function this stashes on window.__mockGraphicsRestartHoldRelease.
        // Default behaviour (hold unset) is unchanged: resolves immediately.
        if (window.__mockGraphicsRestartHold === true) {
          return new Promise(function (resolve) {
            window.__mockGraphicsRestartHoldRelease = resolve;
          });
        }
        return Promise.resolve();
      },
    },

    // Display language. The real bridge reads the boot locale off the window's
    // command line; the mock reads the config's displayLanguage, which is what
    // main would have started in. getInfo mirrors readLanguageInfo: the shipped
    // list is DEFAULT_SHIPPED_LOCALES unless a spec seeds
    // window.__mockShippedLocales, and the suggestion is
    // window.__mockLanguageSuggestion while the config has not answered it, and
    // counts each call in window.__mockLanguageGetInfoCalls so a spec can tell a
    // component that asked main from one that never did.
    language: {
      getBootLocale: function () {
        return typeof config.displayLanguage === 'string' ? config.displayLanguage : 'en';
      },
      getInfo: async function () {
        window.__mockLanguageGetInfoCalls = (window.__mockLanguageGetInfoCalls || 0) + 1;
        var shippedLocales = (Array.isArray(window.__mockShippedLocales) ? window.__mockShippedLocales : DEFAULT_SHIPPED_LOCALES).slice();
        var suggestion = config.hasAnsweredLanguageSuggestion === true
          ? null
          : (window.__mockLanguageSuggestion || null);
        return {
          locale: typeof config.displayLanguage === 'string' ? config.displayLanguage : 'en',
          shippedLocales: shippedLocales,
          suggestion: suggestion,
        };
      },
      // The real handler saves and restarts. The mock records the request in
      // window.__mockLanguageRestartRequests and applies the same config write.
      // Like saveLanguageForRestart, it rejects a language that does not ship.
      // Set window.__mockLanguageRestartRejects = true to simulate a failed save.
      // Test hook: set window.__mockLanguageRestartHold = true to hold each call
      // pending after it is recorded, so a spec can drive a second confirm (a
      // second Enter, a second click) while the first is still in flight, the way
      // useLanguageRestart's restartInFlightRef guard is meant to be exercised,
      // as __mockGraphicsRestartHold does for the Graphics restart. Calling
      // window.__mockLanguageRestartHoldRelease() resolves every held call. With
      // the hold unset the call resolves immediately.
      setLanguageAndRestart: function (locale) {
        var shipped = Array.isArray(window.__mockShippedLocales) ? window.__mockShippedLocales : DEFAULT_SHIPPED_LOCALES;
        if (shipped.indexOf(locale) === -1) {
          return Promise.reject(new Error('mock language.setLanguageAndRestart: ' + locale + ' does not ship'));
        }
        if (window.__mockLanguageRestartRejects === true) {
          return Promise.reject(new Error('mock language.setLanguageAndRestart rejection'));
        }
        if (!Array.isArray(window.__mockLanguageRestartRequests)) window.__mockLanguageRestartRequests = [];
        window.__mockLanguageRestartRequests.push(locale);
        config = deepMerge(config, { displayLanguage: locale, hasAnsweredLanguageSuggestion: true });
        if (window.__mockLanguageRestartHold === true) {
          return new Promise(function (resolve) {
            if (!Array.isArray(window.__mockLanguageRestartHeld)) window.__mockLanguageRestartHeld = [];
            window.__mockLanguageRestartHeld.push(resolve);
            window.__mockLanguageRestartHoldRelease = function () {
              var held = window.__mockLanguageRestartHeld;
              window.__mockLanguageRestartHeld = [];
              held.forEach(function (release) { release(); });
            };
          });
        }
        return Promise.resolve();
      },
    },

    announcements: {
      getHistory: async function () {
        return window.__mockAnnouncementHistory || [];
      },
      markRead: async function (announcementId) {
        window.__mockAnnouncementMarkReadCalls.push(announcementId);
        // Stamp the backing array too, not just the store's optimistic copy,
        // so a later getHistory() (HMR resync) agrees with the badge.
        window.__mockAnnouncementHistory = (window.__mockAnnouncementHistory || []).map(
          function (entry) {
            if (entry.announcement.id !== announcementId || entry.readAt !== null) return entry;
            return {
              announcement: entry.announcement,
              firstSeenAt: entry.firstSeenAt,
              readAt: new Date().toISOString(),
            };
          },
        );
      },
      onChanged: function (callback) {
        // Tests fire the changed push via
        // `window.__mockFireAnnouncementsChanged([announcement, ...])`, which
        // delivers `{ history }`. The listener array and the fire hook
        // itself are installed eagerly at mock-bootstrap time (see top of
        // file), not lazily here.
        window.__mockAnnouncementsChangedListeners.push(callback);
        return function () {
          var listeners = window.__mockAnnouncementsChangedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    },

    mcpServer: {
      checkConnection: async function (options) {
        window.__mockMcpConnectionCalls.push(options || {});
        var answer = window.__mockMcpConnection;
        return typeof answer === 'function' ? answer(options || {}) : answer;
      },
      onConnectionFailed: function (callback) {
        window.__mockMcpConnectionFailedListeners.push(callback);
        return function () {
          var listeners = window.__mockMcpConnectionFailedListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    },

    notifications: {
      show: noop,
      onClicked: function (callback) {
        // Tests fire the click push via `window.__mockFireNotificationClicked(projectId,
        // taskId)`. The listener array and the fire hook itself are installed eagerly at
        // mock-bootstrap time (see top of file), not lazily here.
        window.__mockNotificationClickListeners.push(callback);
        return function () {
          var listeners = window.__mockNotificationClickListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
      // A spec sets `window.__mockCustomSoundPick` to answer the Custom file choice.
      // `window.__mockCustomSoundPickRejects = 'reason'` makes it reject, as main's IPC
      // does when the file dialog or the copy throws.
      pickSound: function () {
        if (window.__mockCustomSoundPickRejects) {
          return Promise.reject(new Error(String(window.__mockCustomSoundPickRejects)));
        }
        return Promise.resolve(window.__mockCustomSoundPick || { status: 'cancelled' });
      },
      readSound: function () { return Promise.resolve(null); },
      onPlaySound: function (callback) {
        // Main pushes the event key when a desktop notification left its sound to this
        // window. Tests fire it with `window.__mockFirePlaySound(eventKey)`. A REAL
        // unsubscribe, like onClicked, so a StrictMode double mount leaves one listener.
        if (!window.__mockPlaySoundListeners) window.__mockPlaySoundListeners = [];
        window.__mockPlaySoundListeners.push(callback);
        if (!window.__mockFirePlaySound) {
          window.__mockFirePlaySound = function (eventKey) {
            var listeners = (window.__mockPlaySoundListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](eventKey); }
          };
        }
        return function () {
          var listeners = window.__mockPlaySoundListeners || [];
          var idx = listeners.indexOf(callback);
          if (idx >= 0) listeners.splice(idx, 1);
        };
      },
    },

    window: {
      minimize: function () { windowControlCalls.push('minimize'); },
      maximize: function () { windowControlCalls.push('maximize'); },
      close: function () { windowControlCalls.push('close'); },
      flashFrame: noop,
      isFocused: function () { return Promise.resolve(true); },
      // No compositor to read in a browser: a swap drag floats its stand-in
      // card instead. Tests can hand back a picture via window.__mockCaptureRegion.
      captureRegion: function () { return Promise.resolve(window.__mockCaptureRegion || null); },
    },

    popOut: {
      // Resolves the seedable boolean (window.__mockPopOut.setOpenResult): false
      // simulates the main-side maxInstances cap refusing the open.
      // The seed is logged with the open: no window here receives it.
      open: function (kind, params, seed) { popOutCalls.push({ type: 'open', kind: kind, params: params, seed: seed }); return Promise.resolve(popOutOpenResult); },
      close: function (kind, params) { popOutCalls.push({ type: 'close', kind: kind, params: params }); return Promise.resolve(); },
      focus: function (kind, params) {
        popOutCalls.push({ type: 'focus', kind: kind, params: params });
        if (popOutOpenKeys.indexOf(popOutKeyOf(kind, params)) === -1) return Promise.resolve(false);
        if (kind === 'command-terminal' && params.focusSessionId) {
          var session = sessions.find(function (row) { return row.id === params.focusSessionId && row.projectId === params.projectId; });
          if (!session) return Promise.resolve(false);
          popOutCommandTerminalRevealSubscribers.slice().forEach(function (callback) { callback(session); });
        }
        return Promise.resolve(true);
      },
      onCommandTerminalReveal: function (callback) {
        popOutCommandTerminalRevealSubscribers.push(callback);
        return function () {
          var index = popOutCommandTerminalRevealSubscribers.indexOf(callback);
          if (index !== -1) popOutCommandTerminalRevealSubscribers.splice(index, 1);
        };
      },
      isOpen: function (kind, params) { return Promise.resolve(popOutOpenKeys.indexOf(popOutKeyOf(kind, params)) !== -1); },
      // Resolves the same set __mockFirePopOutChanged last pushed, so App.tsx's
      // mount-time loadOpen() (and its HMR re-sync) cannot land late and clobber
      // a simulated open set.
      listOpen: function () { return Promise.resolve(popOutOpenKeys.slice()); },
      onChanged: function (callback) {
        popOutChangedSubscribers.push(callback);
        return function () {
          var index = popOutChangedSubscribers.indexOf(callback);
          if (index !== -1) popOutChangedSubscribers.splice(index, 1);
        };
      },
      // Not on the real bridge: the slot a spec assigns to make this page a
      // pop-out (window.electronAPI.popOut.descriptor = { kind, params }), which
      // getDescriptor() below answers from, as the preload answers from its own.
      descriptor: null,
      getDescriptor: function () { return window.electronAPI.popOut.descriptor; },
      // A spec makes this page a WARM pop-out by assigning the kind
      // (window.electronAPI.popOut.warmKind = 'changes-file'), then adopts it
      // with window.__mockPopOut.adopt(descriptor).
      warmKind: null,
      // Pending until __mockPopOut.adopt() runs, as main's answer is until an
      // open adopts the window. Stores the descriptor first, as the preload does.
      awaitAdoption: function () {
        if (popOutAdoptedDescriptor) {
          return Promise.resolve({ descriptor: popOutAdoptedDescriptor, seed: popOutLoadedPageSeed });
        }
        return new Promise(function (resolve) { popOutAdoptionWaiters.push(resolve); });
      },
      setPrewarmDemand: function (kind, wanted) {
        popOutPrewarmCalls.push({ kind: kind, wanted: wanted });
        return Promise.resolve();
      },
    },

    // Workflows. In-memory, on each task's own board's swimlanes (boardLanes:
    // a UI spec's untagged set, or one project's tagged set). Seed from a spec
    // (read lazily on the first call, like __mockAutomations):
    //   window.__mockWorkflows = [ { workflow: <Workflow row>, projectId?: 'p1' } ]
    //   window.__mockWorkflowLinks = [ { workflow_id, blocker_task_id, blocked_task_id, blocker_project_id? } ]
    // A link whose blocker is not a task here reads as main's linkEndState reads
    // it: held (named 'a task') when window.__mockUnreadableProjects lists its
    // blocker_project_id, else gone (left out, as the engine drops it).
    // A started workflow's tasks are ordinary task fixtures carrying workflow_id.
    // The engine does not run here: Start creates the tasks in To Do and stops.
    // window.__mockFireWorkflowChanged({ projectId, workflowId }) pushes a change.
    // window.__mockHoldNextWorkflowGet = true holds the next get() until
    // window.__mockReleaseWorkflowGet() runs; window.__mockWorkflowSetPositionsRejectOnce
    // = 'message' makes the next setPositions() throw before it writes anything.
    // window.__mockNewWorkflowId = 'wf-...' is the id create() gives a new workflow while no
    // workflow holds it, so a recording made against that id (a web demo scene's New workflow)
    // can name the workflow the page creates; once taken, create() falls back to a random id.
    workflows: (function () {
      var entries = [];
      var links = [];
      var hydrated = false;
      var listeners = [];
      // The session each workflow's agent started over in, by workflow id, as
      // main's workflow-agent.ts keeps it. Set by __mockWorkflowAgentStartOver.
      var startedOverSessions = {};

      function fireMockWorkflowAgentStatus(session) {
        if (window.__mockFireStatus) window.__mockFireStatus(session.id, JSON.parse(JSON.stringify(session)));
      }

      function makeMockWorkflowAgentSession(projectId, workflowId) {
        return {
          id: crypto.randomUUID(),
          taskId: workflowId,
          projectId: projectId,
          pid: null,
          status: 'running',
          shell: '/bin/bash',
          cwd: '/mock/project',
          startedAt: new Date().toISOString(),
          exitCode: null,
          resuming: false,
          transient: true,
          workflowId: workflowId,
          commandTerminalSlot: null,
          commandTerminalBranch: null,
          commandTerminalLabel: null,
          isolatedSwimlaneId: null,
          agentSessionId: crypto.randomUUID(),
        };
      }

      // Mirrors main's checks before a start, over the mock's own agent list:
      // `workflowAgentSetupGap` (src/shared/workflows/workflow-agent-choice.ts), so no start
      // until Settings > Workflows names an agent that can be a workflow's agent,
      // with a model when its CLI takes one; then the CLI's detection, which main
      // reports as unavailable when it is not installed. Null when a start may run.
      async function mockWorkflowAgentRefusal() {
        var choice = (config && config.workflows) || {};
        var setupNeeded = { session: null, unavailable: null, setupNeeded: true, startsOnRequest: false };
        if (!choice.agent) return setupNeeded;
        var agents = await window.electronAPI.agents.list(false, undefined, true);
        var candidate = agents.find(function (entry) { return entry.name === choice.agent; });
        if (!candidate || !candidate.supportsWorkflowAgent) return setupNeeded;
        var takesModel = Boolean(candidate.capabilities && candidate.capabilities.supportsModelOverride);
        if (takesModel && !choice.model) return setupNeeded;
        if (!candidate.found) {
          return { session: null, unavailable: 'Kangentic cannot find ' + (candidate.displayName || candidate.name) + ' on this machine.', setupNeeded: false, startsOnRequest: false };
        }
        return null;
      }

      function findMockWorkflowAgent(workflowId) {
        return sessions.find(function (candidate) { return candidate.workflowId === workflowId && candidate.status !== 'exited'; });
      }

      async function openMockWorkflowAgent(projectId, workflowId, resume) {
        if (window.__mockWorkflowAgentUnavailable) {
          return { session: null, unavailable: String(window.__mockWorkflowAgentUnavailable), setupNeeded: false, startsOnRequest: false };
        }
        var before = findMockWorkflowAgent(workflowId);
        // As main does before any start: a live agent comes back as it is, and
        // an open leaves a paused one paused. A Resume or a new start needs the setting.
        if (before && (before.status !== 'suspended' || !resume)) {
          return { session: JSON.parse(JSON.stringify(before)), unavailable: null, setupNeeded: false, startsOnRequest: false };
        }
        // As main's `planNoAgentHasSeen`, by the rule it shares with the pane
        // (`awaitsFirstAgent`, src/shared/workflows/workflow-agent-first-open.ts): an open
        // on a workflow with tasks and no agent ever recorded starts nothing,
        // before any setting check. The tasks are the draft's before Start and
        // the board's after. The pane's Ask for changes comes back as a resume.
        if (!resume) {
          hydrate();
          var planned = entries.find(function (entry) { return entry.workflow.id === workflowId; });
          var plannedWorkflow = planned ? planned.workflow : null;
          var plannedTaskCount = !plannedWorkflow ? 0
            : plannedWorkflow.state === 'draft'
              ? (plannedWorkflow.draft ? plannedWorkflow.draft.tasks.length : 0)
              : createdTasks(workflowId).length;
          if (plannedWorkflow && plannedWorkflow.state !== 'done' && plannedWorkflow.agent_name === null && plannedTaskCount > 0) {
            return { session: null, unavailable: null, setupNeeded: false, startsOnRequest: true };
          }
        }
        var refusal = await mockWorkflowAgentRefusal();
        if (refusal) return refusal;
        // Read again after the await: an open in flight alongside this one may have started it.
        var existing = findMockWorkflowAgent(workflowId);
        if (existing && resume && existing.status === 'suspended') {
          existing.status = 'running';
          // A normal resume ends what the pane said about a start-over.
          delete startedOverSessions[workflowId];
          fireMockWorkflowAgentStatus(existing);
        }
        if (existing) return { session: JSON.parse(JSON.stringify(existing)), unavailable: null, setupNeeded: false, startsOnRequest: false };
        var session = makeMockWorkflowAgentSession(projectId, workflowId);
        sessions.push(session);
        // Main records the conversation on the workflow at every start, on the
        // Workflow agent setting's agent (the refusal check above passed it).
        var owner = entries.find(function (entry) { return entry.workflow.id === workflowId; });
        if (owner && !owner.workflow.agent_session_id) {
          owner.workflow.agent_name = ((config && config.workflows) || {}).agent || 'claude';
          owner.workflow.agent_session_id = session.agentSessionId;
          owner.workflow.agent_cwd = session.cwd;
        }
        fireMockWorkflowAgentStatus(session);
        return { session: JSON.parse(JSON.stringify(session)), unavailable: null, setupNeeded: false, startsOnRequest: false };
      }

      function hydrate() {
        if (hydrated) return;
        hydrated = true;
        (window.__mockWorkflows || []).forEach(function (seed) {
          var row = seed.workflow || seed;
          entries.push({
            projectId: seed.projectId || null,
            workflow: Object.assign({
              brief: null, source_task_id: null, state: 'draft', draft: null, color_slot: 1, revision: 1,
              created_at: now(), started_at: null, finished_at: null, paused_at: null, reopened_tasks: null, agent_name: null, agent_session_id: null, agent_cwd: null, agent_read_project_ids: [], plan_approval: null,
            }, JSON.parse(JSON.stringify(row))),
          });
        });
        (window.__mockWorkflowLinks || []).forEach(function (link) { links.push(Object.assign({}, link)); });
      }

      function homeOf(entry) { return entry.projectId || currentProjectId; }

      // tasks.update asks this, as main's taskHoldRefusal does: the title of a
      // running or paused workflow, or null for one that is finished or gone.
      window.__mockOpenWorkflowTitle = function (workflowId) {
        hydrate();
        var entry = entries.find(function (candidate) { return candidate.workflow.id === workflowId; });
        if (!entry || (entry.workflow.state !== 'running' && entry.workflow.state !== 'paused')) return null;
        return entry.workflow.title;
      };

      // projectBoards.delete asks this, as main's boardDeleteBlock does: the titles of the
      // unfinished workflows with a task on the board, or a draft that plans one there.
      window.__mockUnfinishedWorkflowsOnBoard = function (projectId, boardId, boardTasks) {
        hydrate();
        return entries.filter(function (entry) {
          if (entry.workflow.state === 'done') return false;
          if (boardTasks.some(function (task) { return task.workflow_id === entry.workflow.id; })) return true;
          var planned = (entry.workflow.draft && entry.workflow.draft.tasks) || [];
          return entry.workflow.state === 'draft' && planned.some(function (task) {
            if (task.existing_task_id) return boardTasks.some(function (card) { return card.id === task.existing_task_id; });
            return (task.project_id || homeOf(entry)) === projectId && (task.board_id || mockHomeBoardIdOf(projectId)) === boardId;
          });
        }).map(function (entry) { return entry.workflow.title; });
      };

      function blockerHeld(link) {
        return (window.__mockUnreadableProjects || []).indexOf(link.blocker_project_id) !== -1;
      }

      function requireEntry(projectId, workflowId) {
        hydrate();
        var entry = entries.find(function (candidate) { return candidate.workflow.id === workflowId; });
        if (!entry) throw new Error('No workflow "' + workflowId + '" in this project.');
        return entry;
      }

      function emit(projectId, workflowId, boardChanged) {
        var event = { projectId: projectId, workflowId: workflowId };
        setTimeout(function () { listeners.slice().forEach(function (fn) { fn(event); }); }, 0);
        if (boardChanged && window.__mockFireTaskMovedByAutomation) window.__mockFireTaskMovedByAutomation(projectId);
      }
      window.__mockFireWorkflowChanged = function (event) {
        listeners.slice().forEach(function (fn) { fn(event); });
      };
      // A resume the agent CLI could not honour, as main's startOverIfResumeFailed
      // handles it: the agent's session exits, a new one starts on a new
      // conversation, the summary names it, and a change is pushed.
      window.__mockWorkflowAgentStartOver = function (workflowId) {
        var entry = requireEntry(null, workflowId);
        var previous = sessions.find(function (candidate) { return candidate.workflowId === workflowId && candidate.status !== 'exited'; });
        if (previous) {
          previous.status = 'exited';
          previous.exitCode = 1;
          fireMockWorkflowAgentStatus(previous);
        }
        var session = makeMockWorkflowAgentSession(homeOf(entry), workflowId);
        sessions.push(session);
        entry.workflow.agent_session_id = session.agentSessionId;
        startedOverSessions[workflowId] = session.id;
        fireMockWorkflowAgentStatus(session);
        emit(homeOf(entry), workflowId, false);
        return session.id;
      };
      // The workflow's agent saves a plan (kangentic_save_workflow on a draft), as main's savePlan
      // stores it: the draft replaced whole, the title when a non-blank one is given (trimmed, as
      // the repository's saveDraft keeps the old one otherwise), the revision moved on, and a
      // change pushed. Returns what it replaced, so a caller can put it back. A seed hook: the
      // plans it gets are the ones a recording saved, so it runs none of savePlan's validation.
      window.__mockSaveWorkflowPlan = function (workflowId, plan) {
        var entry = requireEntry(null, workflowId);
        if (entry.workflow.state !== 'draft') throw new Error('"' + entry.workflow.title + '" has started, so its plan is its tasks now.');
        var replaced = { title: entry.workflow.title, draft: entry.workflow.draft };
        entry.workflow.draft = JSON.parse(JSON.stringify(plan.draft));
        var nextTitle = typeof plan.title === 'string' ? plan.title.trim() : '';
        if (nextTitle) entry.workflow.title = nextTitle;
        entry.workflow.revision += 1;
        emit(homeOf(entry), workflowId, false);
        return replaced;
      };
      // The agent's CLI ends on its own (the user typed /exit): its session
      // exits and nothing starts in its place. Main resumes the conversation on
      // the pane's next open, as it does for any workflow with no live session.
      window.__mockWorkflowAgentExit = function (workflowId) {
        var live = sessions.find(function (candidate) { return candidate.workflowId === workflowId && candidate.status !== 'exited'; });
        if (!live) return null;
        live.status = 'exited';
        live.exitCode = 0;
        fireMockWorkflowAgentStatus(live);
        return live.id;
      };

      // A board's columns, as main reads them from that project's own database.
      // Where the lanes are tagged by project (the web build's sample install
      // seeds three boards), a project has only its own; untagged lanes (a UI
      // spec's one set) belong to every project.
      // Then one board of it: the task's own once it has a column, else the
      // one a planned task names, else the project's home board.
      function boardLanes(projectId, task) {
        var tagged = swimlanes.filter(function (lane) { return lane.projectId === projectId; });
        var lanes = tagged.length > 0 ? tagged : swimlanes.filter(function (lane) { return !lane.projectId; });
        var own = task && task.swimlane_id ? lanes.find(function (lane) { return lane.id === task.swimlane_id; }) : null;
        var boardId = own ? mockBoardIdOfLane(own, projectId) : (task && task.board_id) || mockHomeBoardIdOf(projectId);
        var ofBoard = lanes.filter(function (lane) { return mockBoardIdOfLane(lane, projectId) === boardId; });
        return ofBoard.length > 0 ? ofBoard : lanes;
      }
      // The board a workflow task sits on, as main's read model names it: a task
      // row's projectId tag (tasks.list scopes a row by it), a planned task's
      // project_id, else the workflow's home.
      function boardOf(entry, task) {
        return task.projectId || task.project_id || homeOf(entry);
      }
      // A task made on another board is that board's project's row, as main
      // creates it in that project's database, so boardOf reads it there later.
      // A home-board row stays untagged, which every UI spec's one board reads.
      function tagBoard(row, entry, projectId) {
        if (projectId && projectId !== homeOf(entry)) row.projectId = projectId;
      }

      // KEEP IN SYNC with src/shared/workflows/workflow-route.ts.
      function candidates(projectId, task) {
        return boardLanes(projectId, task).filter(function (lane) {
          return !lane.is_archived && !lane.is_ghost && lane.role !== 'todo' && lane.role !== 'done';
        }).sort(function (left, right) { return left.position - right.position; });
      }
      function routeColumns(route, projectId) {
        var list = candidates(projectId, route);
        if (list.length === 0) return [];
        var start = route.route_start_swimlane_id ? list.findIndex(function (lane) { return lane.id === route.route_start_swimlane_id; }) : 0;
        var last = route.route_last_swimlane_id ? list.findIndex(function (lane) { return lane.id === route.route_last_swimlane_id; }) : list.length - 1;
        var from = start >= 0 ? start : 0;
        var to = last >= 0 ? last : list.length - 1;
        if (to < from) return [];
        var skipped = route.skipped_swimlane_ids || [];
        return list.slice(from, to + 1).filter(function (lane) { return skipped.indexOf(lane.id) === -1; });
      }
      function routeFromColumns(ids, projectId) {
        var list = candidates(projectId);
        var first = list.findIndex(function (lane) { return ids.indexOf(lane.id) !== -1; });
        if (first < 0) return null;
        var last = first;
        list.forEach(function (lane, index) { if (ids.indexOf(lane.id) !== -1) last = index; });
        return {
          route_start_swimlane_id: first === 0 ? null : list[first].id,
          route_last_swimlane_id: last === list.length - 1 ? null : list[last].id,
          skipped_swimlane_ids: list.slice(first, last + 1).filter(function (lane) { return ids.indexOf(lane.id) === -1; }).map(function (lane) { return lane.id; }),
        };
      }
      // A lane id is unique across boards, so finding one needs no board.
      function laneOf(id) { return swimlanes.find(function (lane) { return lane.id === id; }); }
      // KEEP IN SYNC with todoColumn and doneColumn in src/shared/workflows/workflow-route.ts.
      function todoLane(projectId, task) { return boardLanes(projectId, task).find(function (lane) { return lane.role === 'todo' && !lane.is_ghost; }); }
      function doneLane(projectId, task) { return boardLanes(projectId, task).find(function (lane) { return lane.role === 'done' && !lane.is_ghost; }); }
      // `waits` is { asked: ids, board: ids }; a skipped step waits for no one.
      // KEEP IN SYNC with step() in src/shared/workflows/workflow-route.ts.
      function step(lane, state, waits) {
        var wait = null;
        if (waits && state !== 'skipped') {
          if (waits.board.indexOf(lane.id) !== -1) wait = 'board';
          else if (waits.asked.indexOf(lane.id) !== -1) wait = 'asked';
        }
        return { swimlaneId: lane.id, name: lane.name, color: lane.color || null, icon: lane.icon || null, state: state, finishedAt: null, wait: wait };
      }
      // A person's gate by its own turn-end rows (a Board Wait): a row on the
      // user's message that moves the card forward, or agent rows that all send
      // it back. A simplified read of isSendBackOnly and columnExitRows in
      // src/main/workflows/workflow-step-condition.ts: Move to column rows with a
      // Text match, their target by name or the next column.
      function boardWaitIdsOf(projectId) {
        hydrateSeededAutomations();
        var lanes = boardLanes(projectId).filter(function (lane) { return !lane.is_ghost; })
          .sort(function (left, right) { return left.position - right.position; });
        function isForward(target, from) { return target.role === 'done' || target.position > from.position; }
        return candidates(projectId).filter(function (lane) {
          var targets = automations.filter(function (row) {
            return row.swimlane_id === lane.id && row.enabled !== false && row.trigger === 'turn_end'
              && row.type === 'move_to_column' && typeof row.final_line === 'string' && row.final_line.trim() !== '';
          }).map(function (row) {
            var named = row.config && typeof row.config.targetColumn === 'string' ? row.config.targetColumn.trim().toLowerCase() : '';
            var target = !named || named === 'next'
              ? lanes.find(function (candidate) { return candidate.position > lane.position; })
              : lanes.find(function (candidate) { return candidate.name.trim().toLowerCase() === named; });
            return { source: row.text_match_source === 'user' ? 'user' : 'agent', target: target && target.id !== lane.id ? target : null };
          });
          if (targets.some(function (row) { return row.source === 'user' && row.target && isForward(row.target, lane); })) return true;
          var agentTargets = targets.filter(function (row) { return row.source === 'agent' && row.target; });
          return agentTargets.length > 0 && !agentTargets.some(function (row) { return isForward(row.target, lane); });
        }).map(function (lane) { return lane.id; });
      }
      // The Asked Waits a route keeps: on the route, and not a Board Wait.
      // KEEP IN SYNC with waitsOnRoute and askedWaits in src/main/workflows/.
      function askedWaitsOn(route, projectId, ids) {
        var onRoute = routeColumns(route, projectId).map(function (lane) { return lane.id; });
        var board = boardWaitIdsOf(projectId);
        return (ids || []).filter(function (id) { return onRoute.indexOf(id) !== -1 && board.indexOf(id) === -1; });
      }
      // KEEP IN SYNC with refuseWaitIds in src/main/workflows/workflow-wait.ts
      // and the texts in src/shared/workflows/workflow-refusals.ts.
      function refuseWaits(route, projectId, ids, label) {
        var list = candidates(projectId);
        var onRoute = routeColumns(route, projectId);
        ids.forEach(function (id) {
          var lane = list.find(function (candidate) { return candidate.id === id; });
          if (!lane) {
            var todo = todoLane(projectId);
            var done = doneLane(projectId);
            throw new Error('Only a column between ' + (todo ? todo.name : 'To Do') + ' and ' + (done ? done.name : 'Done') + ' can be in wait.');
          }
          if ((route.skipped_swimlane_ids || []).indexOf(id) !== -1) throw new Error(lane.name + ' is in skip, so it cannot also be in wait. Take it out of one list.');
          if (!onRoute.some(function (column) { return column.id === id; })) {
            var first = onRoute[0] ? onRoute[0].name : (list[0] ? list[0].name : '');
            var last = onRoute.length ? onRoute[onRoute.length - 1].name : first;
            throw new Error(lane.name + ' is not on ' + label + '\'s route, which runs ' + first + ' to ' + last + '.');
          }
        });
      }

      function createdTasks(workflowId) {
        return tasks.concat(archivedTasks).filter(function (task) { return task.workflow_id === workflowId; });
      }
      function placeOf(task) {
        var lane = laneOf(task.swimlane_id);
        if (task.archived_at || (lane && lane.role === 'done')) return 'done';
        return lane && lane.role === 'todo' ? 'todo' : 'working';
      }
      // Why a board task cannot join a workflow, or null when it can.
      // KEEP IN SYNC with joinRefusal in src/main/workflows/workflow-service.ts
      // and the texts in src/shared/workflows/workflow-refusals.ts.
      function joinRefusalOf(task, projectId) {
        var label = '#' + task.display_id;
        if (placeOf(task) === 'done') return label + ' is done. Only a task not yet in Done can join a workflow.';
        if (task.workflow_id) return label + ' is already in a workflow.';
        if (!todoLane(projectId) || !doneLane(projectId)) return label + ' is on a board with no To Do or no Done column, which a workflow needs.';
        return null;
      }
      // Why a planned task cannot wait for another: it takes in a board task
      // that has started. KEEP IN SYNC with plannedWaitRefusal in workflow-service.ts.
      function plannedWaitRefusalOf(planned) {
        var row = planned && planned.existing_task_id ? tasks.find(function (task) { return task.id === planned.existing_task_id; }) : null;
        return row && placeOf(row) !== 'todo' ? '#' + row.display_id + ' has started. Only a task in To Do can wait for another.' : null;
      }
      // The started tasks a plan makes wait for an unfinished one, which Start
      // resets to To Do. KEEP IN SYNC with startedWaiters in workflow-service.ts.
      function startedWaitersOf(entry) {
        var draft = entry.workflow.draft || { tasks: [], links: [] };
        function takenIn(key) {
          var planned = draft.tasks.find(function (candidate) { return candidate.key === key; });
          return planned && planned.existing_task_id ? tasks.find(function (task) { return task.id === planned.existing_task_id; }) : null;
        }
        return draft.tasks.filter(function (planned) {
          var row = takenIn(planned.key);
          return row && placeOf(row) === 'working' && draft.links.some(function (link) {
            var blocker = takenIn(link.blocker);
            return link.blocked === planned.key && !(blocker && placeOf(blocker) === 'done');
          });
        }).map(function (planned) {
          return { projectId: boardOf(entry, planned), taskId: planned.existing_task_id, displayId: takenIn(planned.key).display_id };
        });
      }
      function stepsOf(task, place, projectId) {
        var onRoute = routeColumns(task, projectId).map(function (lane) { return lane.id; });
        var current = laneOf(task.swimlane_id);
        var waits = { asked: task.wait_swimlane_ids || [], board: boardWaitIdsOf(projectId) };
        var plans = planStepsOf(task, projectId);
        return candidates(projectId).map(function (lane) {
          if (place === 'working' && current && lane.id === current.id) return step(lane, 'current', waits);
          if (onRoute.indexOf(lane.id) === -1) return step(lane, 'skipped', waits);
          if (place === 'done') return step(lane, 'done', waits);
          if (place === 'working' && current && lane.position < current.position) return step(lane, 'done', waits);
          return step(lane, 'ahead', waits);
        }).map(function (built) {
          // KEEP IN SYNC with withPlanSteps in src/main/workflows/workflow-view-service.ts:
          // a plan step's Wait is the task's plan approval, never an Asked Wait (#1352).
          var plan = plans[built.swimlaneId] || null;
          return Object.assign(built, { plan: plan, wait: plan && built.wait === 'asked' ? null : built.wait });
        });
      }
      // The plan-mode columns of a task's whole track, on its route or skipped,
      // keyed by lane id, with whether their agent can approve plans.
      // KEEP IN SYNC with readTaskPlan's planSteps in src/main/plan-approval/workflow-plan-approval.ts.
      // Like taskPlanApprovalOf, it folds no Board Profile.
      function planStepsOf(task, projectId) {
        var project = projects.find(function (candidate) { return candidate.id === projectId; });
        var plans = {};
        candidates(projectId).forEach(function (lane) {
          if (lane.permission_mode !== 'plan') return;
          var agentName = task.agent_override || lane.agent_override || (project && project.default_agent) || 'claude';
          plans[lane.id] = {
            canApprove: PLAN_APPROVING_AGENTS.indexOf(agentName) !== -1,
            agentName: AGENT_DISPLAY_NAMES[agentName] || agentName,
          };
        });
        return plans;
      }

      // A board's To Do and Done columns, as main's readWorkflowDetail reads
      // them (boardEnds), on that board's own lanes (boardLanes).
      function boardEndsOf(projectId, task) {
        function endOf(lane) {
          return lane ? { swimlaneId: lane.id, name: lane.name, color: lane.color || null, icon: lane.icon || null } : null;
        }
        return { todo: endOf(todoLane(projectId, task)), done: endOf(doneLane(projectId, task)) };
      }

      // KEEP IN SYNC with taskPlanApproval (src/shared/workflows/plan-approval.ts) and its
      // main reader (src/main/plan-approval/workflow-plan-approval.ts): a task's
      // own value wins; left alone, it is Automatic only when every plan column
      // on its OWN route is Automatic on an agent that can approve plans; where no
      // plan column's agent can approve, it is Manual. Null when its route has no
      // plan column. A legacy whole-workflow value sits between the two. The mock
      // folds no Board Profile, since no UI spec seeds one on a workflow task.
      // Each column's agent resolves as
      // resolveTargetAgent does: the task's override, then the column's, then the
      // project's default.
      function taskPlanApprovalOf(entry, task, projectId, place) {
        var project = projects.find(function (candidate) { return candidate.id === projectId; });
        var planLanes = [];
        var planColumns = [];
        routeColumns(task, projectId).forEach(function (lane) {
          if (lane.permission_mode !== 'plan') return;
          var agentName = task.agent_override || lane.agent_override || (project && project.default_agent) || 'claude';
          planLanes.push(lane);
          planColumns.push({
            name: lane.name,
            planApproval: lane.plan_approval || 'manual',
            agentCanApprove: PLAN_APPROVING_AGENTS.indexOf(agentName) !== -1,
            agentName: AGENT_DISPLAY_NAMES[agentName] || agentName,
          });
        });
        if (planColumns.length === 0) return null;
        function approves(column) { return column.planApproval === 'automatic' && column.agentCanApprove; }
        var columnValue = planColumns.every(approves) ? 'automatic' : 'manual';
        var canApprove = planColumns.some(function (column) { return column.agentCanApprove; });
        var deciding = planColumns.find(function (column) { return !approves(column); }) || planColumns[0];
        var set = task.plan_approval || entry.workflow.plan_approval || null;
        var passed = place === 'done';
        if (place === 'working') {
          var current = laneOf(task.swimlane_id);
          passed = Boolean(current && current.position > planLanes[planLanes.length - 1].position);
        }
        var unable = planColumns.find(function (column) { return !column.agentCanApprove; });
        return {
          set: set,
          value: canApprove ? (set || columnValue) : 'manual',
          columnValue: columnValue,
          canApprove: canApprove,
          column: { name: deciding.name, boardName: project ? project.name : 'its board' },
          agentName: canApprove ? null : (unable || deciding).agentName,
          waitingAgentName: canApprove && unable ? unable.agentName : null,
          passed: passed,
        };
      }

      // A board's name, or null in a project with one board, as main's boardNameReader answers.
      function boardNameIn(projectId, boardId) {
        var boards = mockBoardsOf(projectId);
        var board = boards.length > 1 ? boards.find(function (candidate) { return candidate.id === boardId; }) : null;
        return board ? board.name || 'Default' : null;
      }
      function detail(entry) {
        var workflow = entry.workflow;
        var home = homeOf(entry);
        var names = {};
        var boardEnds = {};
        var boardNames = {};
        var project = projects.find(function (candidate) { return candidate.id === home; });
        names[home] = project ? project.name : 'Project';
        function noteBoard(projectId, task) {
          var lanes = boardLanes(projectId, task);
          if (lanes.length === 0) return null;
          var boardId = mockBoardIdOfLane(lanes[0], projectId);
          if (!Object.prototype.hasOwnProperty.call(boardEnds, boardId)) boardEnds[boardId] = boardEndsOf(projectId, task);
          var name = boardNameIn(projectId, boardId);
          if (name !== null) boardNames[boardId] = name;
          return boardId;
        }
        var homeBoardId = noteBoard(home, null);
        function noteProject(taskProjectId) {
          if (!names[taskProjectId]) {
            var other = projects.find(function (candidate) { return candidate.id === taskProjectId; });
            names[taskProjectId] = other ? other.name : 'Another project';
          }
        }
        if (workflow.state === 'draft') {
          var draft = workflow.draft || { tasks: [], links: [] };
          return {
            workflow: JSON.parse(JSON.stringify(workflow)),
            homeProjectId: home,
            projectNames: names,
            boardNames: boardNames,
            homeBoardId: homeBoardId,
            boardEnds: boardEnds,
            tasks: draft.tasks.map(function (planned) {
              var taskProjectId = boardOf(entry, planned);
              noteProject(taskProjectId);
              return {
                key: planned.key, projectId: taskProjectId, boardId: noteBoard(taskProjectId, planned), task: null, planned: Object.assign({}, planned),
                title: planned.title, displayId: null, place: 'planned', swimlaneId: null,
                steps: stepsOf(planned, 'planned', taskProjectId), canvasX: planned.canvas_x, canvasY: planned.canvas_y,
                unnamedBlockerCount: 0,
                stallReason: null,
                planApproval: taskPlanApprovalOf(entry, planned, taskProjectId, 'planned'),
              };
            }),
            links: draft.links.map(function (link) { return { blockerKey: link.blocker, blockedKey: link.blocked }; }),
            startedWaiters: startedWaitersOf(entry),
          };
        }
        var created = createdTasks(workflow.id);
        var keys = created.map(function (task) { return task.id; });
        return {
          workflow: JSON.parse(JSON.stringify(workflow)),
          homeProjectId: home,
          projectNames: names,
          boardNames: boardNames,
          homeBoardId: homeBoardId,
          boardEnds: boardEnds,
          startedWaiters: [],
          tasks: created.map(function (task) {
            var place = placeOf(task);
            var taskProjectId = boardOf(entry, task);
            noteProject(taskProjectId);
            return {
              key: task.id, projectId: taskProjectId, boardId: noteBoard(taskProjectId, task), task: withAttachmentCount(task), planned: null,
              title: task.title, displayId: task.display_id, place: place, swimlaneId: task.swimlane_id,
              steps: stepsOf(task, place, taskProjectId), canvasX: task.canvas_x == null ? null : task.canvas_x, canvasY: task.canvas_y == null ? null : task.canvas_y,
              unnamedBlockerCount: links.filter(function (link) {
                return link.workflow_id === workflow.id && link.blocked_task_id === task.id && keys.indexOf(link.blocker_task_id) === -1 && blockerHeld(link);
              }).length,
              stallReason: place === 'done' ? null : stallOf(workflow, task),
              planApproval: taskPlanApprovalOf(entry, task, taskProjectId, place),
            };
          }),
          links: links.filter(function (link) {
            return link.workflow_id === workflow.id && keys.indexOf(link.blocker_task_id) !== -1 && keys.indexOf(link.blocked_task_id) !== -1;
          }).map(function (link) { return { blockerKey: link.blocker_task_id, blockedKey: link.blocked_task_id }; }),
        };
      }

      // The workflow agent for the picker's note. The mock tracks no activity in
      // main, so a running agent reads as idle; a suspended one as paused.
      function agentSummary(workflowId) {
        var agent = sessions.find(function (candidate) { return candidate.workflowId === workflowId && candidate.status !== 'exited'; });
        if (!agent) return null;
        return {
          state: agent.status === 'suspended' ? 'paused' : 'idle',
          lastReplyAt: null,
          startedOverSessionId: startedOverSessions[workflowId] === agent.id ? agent.id : null,
        };
      }

      // Why a running workflow is stalled on a task. Main reads it from the run
      // log; a test seeds it as window.__mockWorkflowStalls = { [taskId]: reason }.
      // As main's stallReader: no mark while the workflow is not running.
      function stallOf(workflow, task) {
        if (workflow.state !== 'running') return null;
        var stalls = window.__mockWorkflowStalls || {};
        return typeof stalls[task.id] === 'string' ? stalls[task.id] : null;
      }

      // A working task whose agent a person or the idle timeout paused, as
      // main's pausedWorkflowTasks reads it: a suspended row with no live row
      // beside it, and a 'system' pause (a quit, a move) left out.
      // KEEP IN SYNC with src/main/workflows/workflow-paused-tasks.ts.
      function pausedTaskOf(task) {
        var rows = sessions.filter(function (row) { return row.taskId === task.id && !row.transient; });
        var live = rows.some(function (row) { return row.status === 'running' || row.status === 'queued'; });
        if (live) return null;
        // The last paused row, as taskSessionStatesOf keeps it.
        var suspendedRows = rows.filter(function (row) { return row.status === 'suspended'; });
        var paused = suspendedRows[suspendedRows.length - 1];
        if (!paused || (paused.suspendedBy !== 'user' && paused.suspendedBy !== 'auto')) return null;
        var lane = laneOf(task.swimlane_id);
        return { taskId: task.id, displayId: task.display_id, columnName: lane ? lane.name : '', suspendedBy: paused.suspendedBy, pausedAt: paused.mockPausedAt || null };
      }

      function summary(entry) {
        var workflow = entry.workflow;
        if (workflow.state === 'draft') {
          return { workflow: JSON.parse(JSON.stringify(workflow)), taskCount: (workflow.draft || { tasks: [] }).tasks.length, doneCount: 0, inProgressCount: 0, queuedCount: 0, blockedCount: 0, neverStartedCount: 0, boardTasks: {}, agent: agentSummary(workflow.id), stalledTasks: [], pausedTasks: [], hiddenBoards: [] };
        }
        var pausedTasks = [];
        var created = createdTasks(workflow.id);
        var counts = { done: 0, working: 0, queued: 0, blocked: 0 };
        var boardTasks = {};
        var stalledTasks = [];
        function noteStall(task) {
          var reason = stallOf(workflow, task);
          if (reason !== null) stalledTasks.push({ taskId: task.id, displayId: task.display_id, reason: reason });
          return reason;
        }
        function hasLinks(taskId) {
          return links.some(function (link) {
            return link.workflow_id === workflow.id && (link.blocker_task_id === taskId || link.blocked_task_id === taskId);
          });
        }
        created.forEach(function (task) {
          var place = placeOf(task);
          if (place === 'done') { counts.done += 1; return; }
          if (place === 'working') {
            counts.working += 1;
            var pausedTask = pausedTaskOf(task);
            if (pausedTask) pausedTasks.push(pausedTask);
            boardTasks[task.id] = { displayId: task.display_id, waitingFor: [], hasLinks: hasLinks(task.id), stallReason: noteStall(task) };
            return;
          }
          var waitingFor = links.filter(function (link) {
            if (link.workflow_id !== workflow.id || link.blocked_task_id !== task.id) return false;
            var blocker = created.find(function (candidate) { return candidate.id === link.blocker_task_id; });
            return blocker ? placeOf(blocker) !== 'done' : blockerHeld(link);
          }).map(function (link) {
            var blocker = created.find(function (candidate) { return candidate.id === link.blocker_task_id; });
            // 'a task' is UNNAMED_BLOCKER_LABEL (src/shared/workflows/workflow-waiting.ts), which this plain script cannot import.
            return blocker ? '#' + blocker.display_id : 'a task';
          });
          counts[waitingFor.length > 0 ? 'blocked' : 'queued'] += 1;
          boardTasks[task.id] = { displayId: task.display_id, waitingFor: waitingFor, hasLinks: hasLinks(task.id), stallReason: noteStall(task) };
        });
        return {
          workflow: JSON.parse(JSON.stringify(workflow)), taskCount: created.length, doneCount: counts.done,
          inProgressCount: counts.working, queuedCount: counts.queued, blockedCount: counts.blocked,
          neverStartedCount: created.filter(neverStarted).length, boardTasks: boardTasks,
          agent: agentSummary(workflow.id),
          stalledTasks: stalledTasks,
          pausedTasks: pausedTasks,
          hiddenBoards: [],
        };
      }

      function editDraft(entry, edit) {
        if (entry.workflow.state !== 'draft') throw new Error('"' + entry.workflow.title + '" has started.');
        var draft = JSON.parse(JSON.stringify(entry.workflow.draft || { tasks: [], links: [] }));
        edit(draft);
        entry.workflow.draft = draft;
        entry.workflow.revision += 1;
        emit(homeOf(entry), entry.workflow.id, false);
      }
      function wouldLoop(edges, blocker, blocked) {
        var seen = {};
        var stack = [blocker];
        while (stack.length > 0) {
          var current = stack.pop();
          if (current === blocked) return true;
          if (seen[current]) continue;
          seen[current] = true;
          edges.forEach(function (edge) { if (edge.blocked === current) stack.push(edge.blocker); });
        }
        return false;
      }
      function requireTask(entry, key) {
        var task = createdTasks(entry.workflow.id).find(function (candidate) { return candidate.id === key; });
        if (!task) throw new Error('That task is no longer in this workflow.');
        return task;
      }
      function membership(task, entry, route) {
        task.workflow_id = entry.workflow.id;
        task.workflow_project_id = homeOf(entry);
        task.route_start_swimlane_id = route.route_start_swimlane_id;
        task.route_last_swimlane_id = route.route_last_swimlane_id;
        task.skipped_swimlane_ids = route.skipped_swimlane_ids;
        // Start copies the planned task's Asked Waits.
        task.wait_swimlane_ids = (route.wait_swimlane_ids || []).slice();
        // A workflow column like the route: Start copies the planned task's.
        task.plan_approval = route.plan_approval || null;
      }
      // Main's isNeverStarted (src/main/workflows/workflow-never-started.ts) also
      // reads the task's session records and its moves; the mock keeps neither,
      // so a task in To Do with no session and no worktree is one that never started.
      function neverStarted(task) {
        return placeOf(task) === 'todo' && !task.session_id && !task.worktree_path;
      }

      function release(task) {
        task.workflow_id = null;
        task.workflow_project_id = null;
        task.route_start_swimlane_id = null;
        task.route_last_swimlane_id = null;
        task.skipped_swimlane_ids = [];
        task.wait_swimlane_ids = [];
        task.plan_approval = null;
      }

      // A planned task's run settings (WorkflowTaskRunSettings), in the task
      // row's shape. KEEP IN SYNC with src/shared/workflows/workflow-run-settings.ts.
      // A plain passthrough of what the form sent, like buildTaskRow: main's
      // profile-vs-pin exclusivity is not copied here.
      var RUN_SETTINGS_FIELDS = ['base_branch', 'use_worktree', 'run_mode', 'profile_id', 'agent_override', 'model_override', 'effort_override', 'permission_mode'];
      function runSettingsOver(current, input) {
        var next = {
          base_branch: null, use_worktree: null, run_mode: 'column_settings', profile_id: null,
          agent_override: null, model_override: null, effort_override: null, permission_mode: null,
        };
        RUN_SETTINGS_FIELDS.forEach(function (field) {
          if (current && current[field] !== undefined) next[field] = current[field];
          if (input && input[field] !== undefined) next[field] = input[field];
        });
        return next;
      }
      // The run settings as buildTaskRow takes them (TaskCreateInput's names), as main's Start does.
      function runSettingsCreateInput(settings) {
        var run = runSettingsOver(settings, null);
        return {
          baseBranch: run.base_branch || undefined,
          useWorktree: run.use_worktree === null ? null : run.use_worktree === 1,
          run_mode: run.run_mode, profile_id: run.profile_id,
          agent_override: run.agent_override, model_override: run.model_override,
          effort_override: run.effort_override, permission_mode: run.permission_mode,
        };
      }

      return {
        list: async function (projectId) {
          hydrate();
          return entries
            .filter(function (entry) { return homeOf(entry) === projectId && entry.workflow.state !== 'done'; })
            .map(summary);
        },
        // Every workflow of every project, finished ones included, as main's
        // listAllWorkflowSummaries returns them: the home first in projectIds,
        // then each project a task lives in.
        listAll: async function () {
          hydrate();
          return entries.map(function (entry) {
            var home = homeOf(entry);
            var projectIds = [home];
            function note(projectId) {
              if (projectId && projectIds.indexOf(projectId) === -1) projectIds.push(projectId);
            }
            if (entry.workflow.state === 'draft') {
              ((entry.workflow.draft || { tasks: [] }).tasks || []).forEach(function (planned) { note(planned.project_id); });
            } else {
              // A UI spec's fixture names its board project_id, and the web demo's rows name it
              // projectId, as the boardOf lookups above read both.
              createdTasks(entry.workflow.id).forEach(function (task) { note(task.projectId || task.project_id); });
            }
            return { homeProjectId: home, projectIds: projectIds, summary: summary(entry) };
          });
        },
        // Main reads the move Start wrote; the mock has no move history, so a
        // seeded started workflow whose source sits in Done stands for one
        // whose Start moved it, and start() above records whether it did.
        // Finished workflows stay, unlike list. A source two workflows share
        // goes to the one that started last, as main credits it.
        listSupersessions: async function (projectId) {
          hydrate();
          var everyTask = tasks.concat(archivedTasks);
          var bySource = {};
          entries
            .filter(function (entry) {
              return homeOf(entry) === projectId && entry.workflow.state !== 'draft' && entry.workflow.source_task_id && entry.supersededSource !== false;
            })
            .slice()
            .sort(function (left, right) { return String(right.workflow.started_at || '').localeCompare(String(left.workflow.started_at || '')); })
            .forEach(function (entry) {
              var sourceId = entry.workflow.source_task_id;
              if (bySource[sourceId]) return;
              var source = everyTask.find(function (task) { return task.id === sourceId; });
              if (!source || placeOf(source) !== 'done' || source.workflow_id === entry.workflow.id) return;
              bySource[sourceId] = { sourceTaskId: sourceId, workflowId: entry.workflow.id, title: entry.workflow.title, colorSlot: entry.workflow.color_slot };
            });
          return Object.keys(bySource).map(function (sourceId) { return bySource[sourceId]; });
        },
        get: async function (projectId, workflowId) {
          // Snapshot at call time, so a held answer is the workflow as it was
          // when it was asked for (the same property __mockHoldNextTaskList keeps).
          var answer = detail(requireEntry(projectId, workflowId));
          // Test hook: hold THIS call's answer until __mockReleaseWorkflowGet().
          // Set window.__mockHoldNextWorkflowGet = true before the call; it is
          // consumed by the next get, and __mockReleaseWorkflowGet exists only
          // while an answer is held, so a spec can poll for "the call is in flight".
          if (window.__mockHoldNextWorkflowGet) {
            window.__mockHoldNextWorkflowGet = false;
            return new Promise(function (resolve) {
              window.__mockReleaseWorkflowGet = function () {
                delete window.__mockReleaseWorkflowGet;
                resolve(answer);
              };
            });
          }
          return answer;
        },
        create: async function (projectId, sourceTaskId) {
          hydrate();
          var source = sourceTaskId ? tasks.find(function (task) { return task.id === sourceTaskId; }) : null;
          var held = entries.filter(function (entry) { return entry.workflow.state !== 'done'; }).map(function (entry) { return entry.workflow.color_slot; });
          var slot = 1;
          while (held.indexOf(slot) !== -1 && slot < 6) slot += 1;
          var namedId = typeof window.__mockNewWorkflowId === 'string' ? window.__mockNewWorkflowId : null;
          var namedIdFree = namedId && !entries.some(function (entry) { return entry.workflow.id === namedId; });
          var workflow = {
            id: namedIdFree ? namedId : uuid(), title: 'Untitled workflow',
            brief: source ? [source.title, source.description].filter(Boolean).join('\n\n') : null,
            source_task_id: source ? source.id : null, state: 'draft', draft: { tasks: [], links: [] },
            color_slot: slot, revision: 1, created_at: now(), started_at: null, finished_at: null, paused_at: null, reopened_tasks: null,
            agent_name: null, agent_session_id: null, agent_cwd: null, agent_read_project_ids: [], plan_approval: null,
          };
          entries.unshift({ projectId: projectId, workflow: workflow });
          emit(projectId, workflow.id, false);
          return JSON.parse(JSON.stringify(workflow));
        },
        rename: async function (projectId, workflowId, title) {
          var entry = requireEntry(projectId, workflowId);
          if (!String(title || '').trim()) throw new Error('A workflow needs a name.');
          entry.workflow.title = String(title).trim();
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, false);
          return JSON.parse(JSON.stringify(entry.workflow));
        },
        // As main's setViewPlanApproval: a planned task's draft entry, or a
        // started task's row, refused once the task has passed its plan column.
        // The columns' own value is stored as nothing (normalizeTaskPlanApproval).
        setTaskPlanApproval: async function (projectId, workflowId, key, planApproval) {
          var entry = requireEntry(projectId, workflowId);
          if (planApproval !== 'automatic' && planApproval !== 'manual' && planApproval !== null) {
            throw new Error('planApproval must be "automatic", "manual", or null.');
          }
          if (entry.workflow.state === 'done') throw new Error('"' + entry.workflow.title + '" is complete.');
          // As main's storedPlanApproval. The mock never adopts a legacy value, so
          // while one is on the workflow the pick is stored as given.
          function normalized(task, place) {
            var view = taskPlanApprovalOf(entry, Object.assign({}, task, { plan_approval: null }), boardOf(entry, task), place);
            if (!view) return planApproval;
            if (entry.workflow.plan_approval) return planApproval || view.columnValue;
            return planApproval === view.columnValue ? null : planApproval;
          }
          if (entry.workflow.state === 'draft') {
            editDraft(entry, function (draft) {
              var planned = draft.tasks.find(function (task) { return task.key === key; });
              if (!planned) throw new Error('That task is no longer in the plan.');
              planned.plan_approval = normalized(planned, 'planned');
            });
            return;
          }
          var task = requireTask(entry, key);
          var place = placeOf(task);
          var label = '#' + task.display_id;
          if (place === 'done') throw new Error(label + ' is done. Its plan approval can no longer change.');
          var view = taskPlanApprovalOf(entry, task, boardOf(entry, task), place);
          if (view && view.passed) throw new Error(label + ' has passed ' + view.column.name + '. Its plan approval can no longer change.');
          task.plan_approval = normalized(task, place);
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
        },
        delete: async function (projectId, workflowId, options) {
          var entry = requireEntry(projectId, workflowId);
          var doomedIds = [];
          if (entry.workflow.state !== 'draft') {
            createdTasks(workflowId).forEach(function (task) {
              if (placeOf(task) === 'done') return;
              if (options && options.deleteNeverStarted === true && neverStarted(task)) doomedIds.push(task.id);
              release(task);
            });
          }
          entries = entries.filter(function (candidate) { return candidate !== entry; });
          links = links.filter(function (link) { return link.workflow_id !== workflowId; });
          // Main deletes each through the board's own task delete (deleteNeverStartedTasks).
          tasks = tasks.filter(function (task) { return doomedIds.indexOf(task.id) === -1; });
          attachments = attachments.filter(function (attachment) { return doomedIds.indexOf(attachment.task_id) === -1; });
          // Main ends the workflow's agent for good (endWorkflowAgent): killed, then its row
          // removed, which the renderer hears as its own push. Left running here, a new workflow
          // given the same id (__mockNewWorkflowId) would reopen the deleted one's agent.
          var endedAgents = sessions.filter(function (session) { return session.workflowId === workflowId; });
          sessions = sessions.filter(function (session) { return session.workflowId !== workflowId; });
          endedAgents.forEach(function (session) {
            session.status = 'exited';
            if (window.__mockFireRemoved) window.__mockFireRemoved(session.id, Object.assign({}, session), session.projectId);
          });
          emit(homeOf(entry), workflowId, true);
          return { deleted: doomedIds.length, failed: [] };
        },
        start: async function (projectId, workflowId, resetTaskIds) {
          var entry = requireEntry(projectId, workflowId);
          var draft = entry.workflow.draft || { tasks: [], links: [] };
          if (entry.workflow.state !== 'draft') throw new Error('"' + entry.workflow.title + '" has already started.');
          if (draft.tasks.length === 0) throw new Error('"' + entry.workflow.title + '" has no tasks yet. Save a plan with kangentic_save_workflow first.');
          // Main's Start re-checks every board task the plan takes in before it
          // writes anything (KEEP IN SYNC with startWorkflow in
          // src/main/workflows/workflow-service.ts): it is still there, can
          // still join, and a started one's route still holds its column,
          // unless Start resets it because it waits (startedWaiters). One
          // already in Done and in no other workflow joins as finished (mirrors
          // finishedTakeIn in workflow-service.ts), and a link where it waits
          // is dropped.
          var resets = startedWaitersOf(entry);
          function isReset(taskId) { return resets.some(function (reset) { return reset.taskId === taskId; }); }
          var finishedKeys = {};
          var countedFinished = [];
          draft.tasks.forEach(function (planned) {
            if (!planned.existing_task_id) return;
            var board = boardOf(entry, planned);
            var existing = tasks.find(function (task) { return task.id === planned.existing_task_id; });
            if (!existing) throw new Error('"' + planned.title + '" takes in a board task that is gone. Save the plan again without it.');
            if (placeOf(existing) === 'done' && !existing.workflow_id) {
              finishedKeys[planned.key] = true;
              countedFinished.push({ projectId: board, taskId: existing.id, displayId: existing.display_id });
              return;
            }
            // One that finished in another workflow is refused for that, not for being done.
            var refusal = placeOf(existing) === 'done' && existing.workflow_id
              ? '#' + existing.display_id + ' is already in a workflow.'
              : joinRefusalOf(existing, board);
            if (refusal) throw new Error('"' + planned.title + '" takes in a board task that can no longer join: ' + refusal + ' Save the plan again without it.');
            var lane = laneOf(existing.swimlane_id);
            if (lane && lane.role !== 'todo' && !isReset(existing.id)) {
              if (!routeColumns(planned, board).some(function (column) { return column.id === lane.id; })) {
                throw new Error('"' + planned.title + '": #' + existing.display_id + ' is in ' + lane.name + ', so its route must include ' + lane.name + '. Save the plan again with a route that does.');
              }
            }
          });
          if (countedFinished.length === draft.tasks.length) {
            throw new Error('"' + entry.workflow.title + '" has nothing left to run: every task it takes in is already done. Save a plan with a task that still has work to do.');
          }
          if (resets.some(function (reset) { return (resetTaskIds || []).indexOf(reset.taskId) === -1; })) {
            var resetLabels = resets.map(function (reset) { return '#' + reset.displayId; }).join(', ');
            throw new Error('Starting "' + entry.workflow.title + '" resets ' + resetLabels + '. Start it again to confirm.');
          }
          resets.forEach(function (reset) {
            var resetRow = tasks.find(function (task) { return task.id === reset.taskId; });
            resetRow.swimlane_id = todoLane(reset.projectId).id;
            resetRow.session_id = null;
          });
          var idByKey = {};
          draft.tasks.forEach(function (planned) {
            // Each task starts in its own board's To Do.
            var board = boardOf(entry, planned);
            var todo = todoLane(board, planned);
            var row;
            if (planned.existing_task_id) {
              // Main's Start takes a board task in where it is (setWorkflowMembership)
              // and creates nothing.
              row = tasks.find(function (task) { return task.id === planned.existing_task_id; });
            } else {
              // Main's Start creates every other task with its planned run settings.
              row = buildTaskRow(Object.assign(
                { title: planned.title, description: planned.description, swimlane_id: todo.id, labels: planned.labels, priority: planned.priority },
                runSettingsCreateInput(planned),
              ), tasks.filter(function (task) { return task.swimlane_id === todo.id; }).length);
              tagBoard(row, entry, board);
              tasks.push(row);
            }
            membership(row, entry, planned);
            row.canvas_x = planned.canvas_x;
            row.canvas_y = planned.canvas_y;
            idByKey[planned.key] = row.id;
          });
          draft.links.forEach(function (link) {
            if (finishedKeys[link.blocked]) return;
            links.push({ workflow_id: workflowId, blocker_task_id: idByKey[link.blocker], blocked_task_id: idByKey[link.blocked] });
          });
          var source = entry.workflow.source_task_id ? tasks.find(function (task) { return task.id === entry.workflow.source_task_id; }) : null;
          // Main's supersedeSourceTask: only an unarchived source still in To Do
          // moves to Done, and only that move makes it superseded
          // (listSupersessions). Main reads the source on the workflow's home
          // board and moves it to that board's Done.
          entry.supersededSource = false;
          var sourceDone = source && !source.archived_at ? doneLane(homeOf(entry)) : null;
          if (source && laneOf(source.swimlane_id) && laneOf(source.swimlane_id).role === 'todo' && sourceDone) {
            source.swimlane_id = sourceDone.id;
            source.archived_at = now();
            entry.supersededSource = true;
          }
          entry.workflow.state = 'running';
          entry.workflow.draft = null;
          entry.workflow.started_at = now();
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
          return { countedFinished: countedFinished };
        },
        pause: async function (projectId, workflowId) {
          var entry = requireEntry(projectId, workflowId);
          if (entry.workflow.state !== 'running') throw new Error('"' + entry.workflow.title + '" is not running.');
          entry.workflow.state = 'paused';
          // Main's setState stamps it on Pause and clears it on every other state.
          entry.workflow.paused_at = now();
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, false);
          // The mock runs no agents, so main's report reads nothing paused.
          return { paused: 0, notLive: 0, failed: [] };
        },
        resume: async function (projectId, workflowId) {
          var entry = requireEntry(projectId, workflowId);
          // As main's resumeWorkflow: a running workflow whose every working
          // task is paused is shown Paused, and Resume wakes those agents
          // without a state change.
          var current = summary(entry);
          var shownPaused = entry.workflow.state === 'running' && current.pausedTasks.length > 0 && current.pausedTasks.length >= current.inProgressCount;
          if (entry.workflow.state !== 'paused' && !shownPaused) throw new Error('"' + entry.workflow.title + '" is not paused.');
          var resumed = 0;
          if (shownPaused) {
            current.pausedTasks.forEach(function (pausedTask) {
              sessions.forEach(function (row) {
                if (row.taskId === pausedTask.taskId && row.status === 'suspended') {
                  row.status = 'running';
                  row.suspendedBy = null;
                  if (typeof window !== 'undefined' && window.__mockFireStatus) window.__mockFireStatus(row.id, row);
                }
              });
              resumed += 1;
            });
          } else {
            entry.workflow.state = 'running';
            entry.workflow.paused_at = null;
            entry.workflow.revision += 1;
          }
          emit(homeOf(entry), workflowId, false);
          return { resumed: resumed, started: 0, alreadyRunning: 0, failed: [] };
        },
        addTask: async function (projectId, workflowId, input) {
          var entry = requireEntry(projectId, workflowId);
          var title = String((input && input.title) || '').trim();
          if (!title) throw new Error('The task needs a title.');
          if (entry.workflow.state === 'draft') {
            var key = '';
            editDraft(entry, function (draft) {
              var index = draft.tasks.length + 1;
              var used = draft.tasks.map(function (task) { return task.key; });
              while (used.indexOf('task-' + index) !== -1) index += 1;
              key = 'task-' + index;
              draft.tasks.push(Object.assign({
                key: key, title: title, description: input.description || '',
                // Main stores the workflow's own project as null.
                project_id: input.projectId && input.projectId !== homeOf(entry) ? input.projectId : null,
                board_id: input.boardId || null,
                existing_task_id: null,
                route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [], wait_swimlane_ids: [],
                labels: input.labels || [], priority: input.priority || 0, canvas_x: null, canvas_y: null,
                plan_approval: null,
              }, runSettingsOver(null, input)));
            });
            return key;
          }
          var todo = todoLane(input.projectId || homeOf(entry), { board_id: input.boardId });
          // A real task in To Do with the settings the form chose, as main's addViewTask makes it.
          var row = buildTaskRow(Object.assign(
            { title: title, description: input.description, swimlane_id: todo.id, labels: input.labels, priority: input.priority },
            runSettingsCreateInput(runSettingsOver(null, input)),
          ), tasks.filter(function (task) { return task.swimlane_id === todo.id; }).length);
          membership(row, entry, { route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [] });
          tagBoard(row, entry, input.projectId);
          tasks.push(row);
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
          return row.id;
        },
        updateTask: async function (projectId, workflowId, key, input) {
          var entry = requireEntry(projectId, workflowId);
          editDraft(entry, function (draft) {
            var planned = draft.tasks.find(function (task) { return task.key === key; });
            if (!planned) throw new Error('That task is no longer in the plan.');
            if (input.title !== undefined) {
              if (!String(input.title).trim()) throw new Error('The task needs a title.');
              planned.title = String(input.title).trim();
            }
            if (input.description !== undefined) planned.description = input.description;
            if (input.labels !== undefined) planned.labels = input.labels;
            if (input.priority !== undefined) planned.priority = input.priority;
            var current = runSettingsOver(planned, null);
            if (input.projectId !== undefined) {
              var storedProject = input.projectId && input.projectId !== homeOf(entry) ? input.projectId : null;
              var projectChanges = storedProject !== (planned.project_id || null);
              var plannedBoard = planned.board_id || mockHomeBoardIdOf(boardOf(entry, planned));
              if (projectChanges || (input.boardId && input.boardId !== plannedBoard)) {
                // Main's updatePlannedTask: a new board resets the route, and a new
                // project the base branch and profile that named the old one's.
                planned.project_id = storedProject;
                planned.board_id = input.boardId || null;
                planned.route_start_swimlane_id = null;
                planned.route_last_swimlane_id = null;
                planned.skipped_swimlane_ids = [];
                planned.wait_swimlane_ids = [];
                if (projectChanges) {
                  current.base_branch = null;
                  current.profile_id = null;
                }
              }
            }
            Object.assign(planned, runSettingsOver(current, input));
          });
        },
        removeTask: async function (projectId, workflowId, key) {
          var entry = requireEntry(projectId, workflowId);
          if (entry.workflow.state === 'draft') {
            editDraft(entry, function (draft) {
              draft.tasks = draft.tasks.filter(function (task) { return task.key !== key; });
              draft.links = draft.links.filter(function (link) { return link.blocker !== key && link.blocked !== key; });
            });
            return;
          }
          var task = requireTask(entry, key);
          if (placeOf(task) === 'done') throw new Error('#' + task.display_id + ' is done and stays with its workflow.');
          release(task);
          links = links.filter(function (link) { return link.blocker_task_id !== key && link.blocked_task_id !== key; });
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
        },
        // KEEP IN SYNC with listJoinCandidates and joinRefusal in src/main/workflows/.
        listJoinCandidates: async function (projectId, workflowId, boardProjectId) {
          var entry = requireEntry(projectId, workflowId);
          var home = homeOf(entry);
          var planned = ((entry.workflow.draft && entry.workflow.draft.tasks) || [])
            .map(function (task) { return task.existing_task_id; })
            .filter(Boolean);
          return tasks.filter(function (task) {
            if ((task.projectId || home) !== boardProjectId) return false;
            return planned.indexOf(task.id) === -1 && joinRefusalOf(task, boardProjectId) === null;
          }).sort(function (first, second) { return second.display_id - first.display_id; }).map(function (task) {
            var lane = laneOf(task.swimlane_id);
            return {
              projectId: boardProjectId,
              taskId: task.id,
              displayId: task.display_id,
              title: task.title,
              place: placeOf(task) === 'todo' ? 'todo' : 'working',
              column: { name: lane ? lane.name : '', color: (lane && lane.color) || null, icon: (lane && lane.icon) || null },
              boardName: lane ? boardNameIn(boardProjectId, mockBoardIdOfLane(lane, boardProjectId)) : null,
            };
          });
        },
        // A board task outside the workflow joins it where it is, as main's
        // addCardBlocker does: into the plan before Start, now after.
        addCardBlocker: async function (projectId, workflowId, blockedKey, cardProjectId, cardTaskId) {
          var entry = requireEntry(projectId, workflowId);
          var card = tasks.find(function (task) { return task.id === cardTaskId; });
          if (!card) throw new Error('That task is no longer on its board.');
          var refusal = joinRefusalOf(card, cardProjectId);
          if (refusal) throw new Error(refusal);
          if (entry.workflow.state === 'draft') {
            editDraft(entry, function (draft) {
              var blockedPlanned = draft.tasks.find(function (task) { return task.key === blockedKey; });
              if (!blockedPlanned) throw new Error('That task is no longer in the plan.');
              var waitRefusal = plannedWaitRefusalOf(blockedPlanned);
              if (waitRefusal) throw new Error(waitRefusal);
              if (draft.tasks.some(function (task) { return task.existing_task_id === card.id; })) throw new Error('#' + card.display_id + ' is already in this plan.');
              var used = draft.tasks.map(function (task) { return task.key; });
              var index = draft.tasks.length + 1;
              while (used.indexOf('task-' + index) !== -1) index += 1;
              var key = 'task-' + index;
              draft.tasks.push({
                key: key, title: card.title, description: '', project_id: cardProjectId === homeOf(entry) ? null : cardProjectId, board_id: null,
                existing_task_id: card.id, route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [], wait_swimlane_ids: [],
                labels: [], priority: 0, canvas_x: null, canvas_y: null, plan_approval: null,
                base_branch: null, use_worktree: null, run_mode: 'column_settings', profile_id: null, agent_override: null,
                model_override: null, effort_override: null, permission_mode: null,
              });
              draft.links.push({ blocker: key, blocked: blockedKey });
            });
            return;
          }
          var blocked = requireTask(entry, blockedKey);
          if (placeOf(blocked) !== 'todo') throw new Error('#' + blocked.display_id + ' has started. Only a task in To Do can wait for another.');
          membership(card, entry, { route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [] });
          card.automations_disabled = false;
          links.push({ workflow_id: workflowId, blocker_task_id: card.id, blocked_task_id: blocked.id });
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
        },
        setLink: async function (projectId, workflowId, blockerKey, blockedKey, linked) {
          var entry = requireEntry(projectId, workflowId);
          if (blockerKey === blockedKey) throw new Error('A task cannot wait for itself.');
          if (entry.workflow.state === 'draft') {
            editDraft(entry, function (draft) {
              draft.links = draft.links.filter(function (link) { return !(link.blocker === blockerKey && link.blocked === blockedKey); });
              if (!linked) return;
              var waitRefusal = plannedWaitRefusalOf(draft.tasks.find(function (task) { return task.key === blockedKey; }));
              if (waitRefusal) throw new Error(waitRefusal);
              if (wouldLoop(draft.links, blockerKey, blockedKey)) throw new Error('That link closes a loop. A workflow\'s links cannot go in a circle.');
              draft.links.push({ blocker: blockerKey, blocked: blockedKey });
            });
            return;
          }
          var blocker = requireTask(entry, blockerKey);
          var blocked = requireTask(entry, blockedKey);
          // Built aside and kept only once every check passes: a refused link
          // leaves the links as they were, as main's does.
          var remaining = links.filter(function (link) { return !(link.blocker_task_id === blocker.id && link.blocked_task_id === blocked.id); });
          if (linked) {
            // KEEP IN SYNC with src/shared/workflows/workflow-refusals.ts.
            if (placeOf(blocked) !== 'todo') throw new Error('#' + blocked.display_id + ' has started. Only a task in To Do can wait for another.');
            if (placeOf(blocker) === 'done') throw new Error('#' + blocker.display_id + ' is done. Waiting for it changes nothing.');
            var edges = remaining.filter(function (link) { return link.workflow_id === workflowId; }).map(function (link) { return { blocker: link.blocker_task_id, blocked: link.blocked_task_id }; });
            if (wouldLoop(edges, blocker.id, blocked.id)) throw new Error('That link closes a loop. A workflow\'s links cannot go in a circle.');
            remaining.push({ workflow_id: workflowId, blocker_task_id: blocker.id, blocked_task_id: blocked.id });
          }
          links = remaining;
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
        },
        setRoute: async function (projectId, workflowId, key, swimlaneIds) {
          var entry = requireEntry(projectId, workflowId);
          // A route is read against the columns of the task's own board.
          function routeOn(task) {
            var route = routeFromColumns(swimlaneIds || [], boardOf(entry, task));
            if (!route) throw new Error('A task visits at least one column.');
            return route;
          }
          if (entry.workflow.state === 'draft') {
            editDraft(entry, function (draft) {
              var planned = draft.tasks.find(function (task) { return task.key === key; });
              if (!planned) throw new Error('That task is no longer in the plan.');
              Object.assign(planned, routeOn(planned));
              // Run off clears that column's Wait.
              planned.wait_swimlane_ids = askedWaitsOn(planned, boardOf(entry, planned), planned.wait_swimlane_ids);
            });
            return;
          }
          var task = requireTask(entry, key);
          Object.assign(task, routeOn(task));
          task.wait_swimlane_ids = askedWaitsOn(task, boardOf(entry, task), task.wait_swimlane_ids);
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
        },
        // KEEP IN SYNC with setViewWait in src/main/workflows/workflow-view-service.ts.
        setWait: async function (projectId, workflowId, key, swimlaneIds) {
          if (!Array.isArray(swimlaneIds)) throw new Error('The columns to wait in must be a list of column ids.');
          var entry = requireEntry(projectId, workflowId);
          var ids = swimlaneIds.filter(function (id, index) { return swimlaneIds.indexOf(id) === index; });
          // A plan step named here is Manual plan approval, never an Asked Wait (#1352).
          // KEEP IN SYNC with splitPlanStepWaits in src/main/workflows/workflow-wait.ts.
          function splitPlanSteps(task, board) {
            var plans = planStepsOf(task, board);
            return {
              waits: ids.filter(function (id) { return !plans[id]; }),
              namesPlanStep: ids.some(function (id) { return Boolean(plans[id]); }),
            };
          }
          // The stored Manual, as storedPlanApproval normalizes it.
          function storedManual(task, board, place) {
            var view = taskPlanApprovalOf(entry, Object.assign({}, task, { plan_approval: null }), board, place);
            return view && view.columnValue === 'manual' && !entry.workflow.plan_approval ? null : 'manual';
          }
          if (entry.workflow.state === 'draft') {
            editDraft(entry, function (draft) {
              var planned = draft.tasks.find(function (task) { return task.key === key; });
              if (!planned) throw new Error('That task is no longer in the plan.');
              var board = boardOf(entry, planned);
              refuseWaits(planned, board, ids, '"' + planned.title + '"');
              var plannedSplit = splitPlanSteps(planned, board);
              planned.wait_swimlane_ids = askedWaitsOn(planned, board, plannedSplit.waits);
              if (plannedSplit.namesPlanStep) planned.plan_approval = storedManual(planned, board, 'planned');
            });
            return;
          }
          var task = requireTask(entry, key);
          var label = '#' + task.display_id;
          if (placeOf(task) === 'done') throw new Error(label + ' is done and stays with its workflow.');
          var taskBoard = boardOf(entry, task);
          refuseWaits(task, taskBoard, ids, label);
          var split = splitPlanSteps(task, taskBoard);
          var planView = split.namesPlanStep ? taskPlanApprovalOf(entry, task, taskBoard, placeOf(task)) : null;
          var setManual = Boolean(planView && planView.value !== 'manual');
          if (setManual && planView.passed) throw new Error(label + ' has passed ' + planView.column.name + '. Its plan approval can no longer change.');
          var next = askedWaitsOn(task, taskBoard, split.waits);
          var current = laneOf(task.swimlane_id);
          if (placeOf(task) === 'working' && current) {
            // A Wait at or before the column the task is in stays as it is.
            var reached = function (list) {
              return list.filter(function (id) { var lane = laneOf(id); return lane && lane.position <= current.position; }).sort().join();
            };
            if (reached(next) !== reached(askedWaitsOn(task, taskBoard, task.wait_swimlane_ids))) {
              throw new Error(label + ' has reached ' + current.name + '. Only the columns after it can change.');
            }
          }
          task.wait_swimlane_ids = next;
          if (setManual) task.plan_approval = storedManual(task, taskBoard, placeOf(task));
          entry.workflow.revision += 1;
          emit(homeOf(entry), workflowId, true);
        },
        setPositions: async function (projectId, workflowId, positions) {
          // Test hook: refuse the next save the way main does, before anything is
          // written and with no change push. Set window.__mockWorkflowSetPositionsRejectOnce
          // = 'message'; it is consumed by the next call.
          if (typeof window !== 'undefined' && window.__mockWorkflowSetPositionsRejectOnce) {
            var refusal = String(window.__mockWorkflowSetPositionsRejectOnce);
            window.__mockWorkflowSetPositionsRejectOnce = null;
            throw new Error(refusal);
          }
          // KEEP IN SYNC with the WORKFLOW_SET_POSITIONS handler in src/main/ipc/handlers/workflows.ts.
          if (positions !== null && !Array.isArray(positions)) throw new Error('Card places must be a list, or null to clear them.');
          var entry = requireEntry(projectId, workflowId);
          var byKey = {};
          (positions || []).forEach(function (position) { byKey[position.key] = position; });
          function place(target, key) {
            if (positions === null) { target.canvas_x = null; target.canvas_y = null; return; }
            if (!byKey[key]) return;
            target.canvas_x = Math.round(byKey[key].x);
            target.canvas_y = Math.round(byKey[key].y);
          }
          if (entry.workflow.state === 'draft') {
            (entry.workflow.draft || { tasks: [] }).tasks.forEach(function (planned) { place(planned, planned.key); });
          } else {
            createdTasks(workflowId).forEach(function (task) { place(task, task.id); });
          }
          emit(homeOf(entry), workflowId, false);
        },
        // The workflow's own agent: a transient session carrying `workflowId`,
        // the row shape main's workflow-agent.ts produces. A test makes it
        // unavailable with window.__mockWorkflowAgentUnavailable = '<reason>'.
        // Nothing starts until config.workflows names the Workflow agent (and
        // its model), as in main: seed it with __mockConfigOverrides.
        // window.__mockWorkflowAgentOpenCount counts the opens (not the resumes).
        // window.__mockWorkflowAgentSetupNeededOnce = true makes the NEXT open answer
        // `setupNeeded: true` whatever config.workflows says, as main does when its
        // own read of the setting disagrees with the pane's; it clears itself.
        agentOpen: async function (projectId, workflowId) {
          window.__mockWorkflowAgentOpenCount = (window.__mockWorkflowAgentOpenCount || 0) + 1;
          if (window.__mockWorkflowAgentSetupNeededOnce) {
            window.__mockWorkflowAgentSetupNeededOnce = false;
            return { session: null, unavailable: null, setupNeeded: true, startsOnRequest: false };
          }
          return openMockWorkflowAgent(projectId, workflowId, false);
        },
        agentResume: async function (projectId, workflowId) {
          return openMockWorkflowAgent(projectId, workflowId, true);
        },
        agentPause: async function (projectId, workflowId) {
          var session = sessions.find(function (candidate) { return candidate.workflowId === workflowId && candidate.status !== 'exited'; });
          if (!session || session.status === 'suspended') return;
          session.status = 'suspended';
          fireMockWorkflowAgentStatus(session);
        },
        onChanged: function (callback) {
          listeners.push(callback);
          return function () {
            var index = listeners.indexOf(callback);
            if (index !== -1) listeners.splice(index, 1);
          };
        },
      };
    })(),

    // Agent Monitor. Machine-global: no projectId, by design.
    // Seed rows from a spec with:
    //   window.__mockMonitorRows = [ { sessionId: 's1', projectId: 'p1', ... } ];
    // and push an update with window.__mockFireMonitorChanged(rows).
    monitor: {
      getSnapshot: function () {
        return Promise.resolve({
          rows: window.__mockMonitorRows || [],
          generatedAt: '2026-01-01T00:00:00.000Z',
        });
      },
      // Subscription handshake (monitor:subscribe / monitor:unsubscribe). The
      // mock has no push pipeline to gate, so subscribe just returns the same
      // seeded snapshot getSnapshot serves; the call log lets a spec assert the
      // monitor registered/unregistered itself.
      __subscribeCalls: 0,
      __unsubscribeCalls: 0,
      subscribe: function () {
        window.electronAPI.monitor.__subscribeCalls += 1;
        return window.electronAPI.monitor.getSnapshot();
      },
      unsubscribe: function () {
        window.electronAPI.monitor.__unsubscribeCalls += 1;
        return Promise.resolve();
      },
      // Call log for assertions: the detached monitor routes clicks through here.
      __revealCalls: [],
      revealTask: function (projectId, taskId) {
        window.electronAPI.monitor.__revealCalls.push({ projectId: projectId, taskId: taskId });
        return Promise.resolve();
      },
      // The project-scoped half of a task detail, for a host that is not that
      // project's board. Resolves from the SAME seeded state the rest of the mock
      // uses, so a monitor-hosted detail sees exactly what the board would - a
      // spec cannot accidentally prove the surface works against invented data.
      // Call log for test assertions (mirrors __subscribeCalls): pins that a
      // detail refetches on a real snapshot change but NOT on every activity tick.
      __getTaskDetailCalls: 0,
      getTaskDetail: function (projectId, taskId) {
        window.electronAPI.monitor.__getTaskDetailCalls += 1;
        var project = null;
        for (var p = 0; p < projects.length; p++) {
          if (projects[p].id === projectId) { project = projects[p]; break; }
        }
        // Archived tasks too, as main's `tasks.getById` reads them: a completed
        // task's detached Changes window looks its row up here.
        var task = null;
        var searched = tasks.concat(archivedTasks);
        for (var t = 0; t < searched.length; t++) {
          if (searched[t].id === taskId) { task = searched[t]; break; }
        }
        if (!project || !task) return Promise.resolve(null);
        return Promise.resolve({
          task: task,
          projectId: projectId,
          projectName: project.name,
          projectPath: project.path,
          defaultAgent: project.default_agent || null,
          swimlanes: swimlanes.slice(),
          boards: mockBoardsOf(projectId).map(function (board) { return { id: board.id, name: board.name }; }),
          // Matches boardConfig.getShortcuts() above, so the monitor-hosted
          // detail and the board-hosted one agree on custom shortcuts.
          shortcuts: [],
          config: {
            labelColors: (config.backlog && config.backlog.labelColors) || {},
            defaultBaseBranch: config.git.defaultBaseBranch,
            worktreesEnabled: config.git.worktreesEnabled,
            // Required by TaskDetailBundle.config, and `useBranchConfig` indexes
            // it without a guard. This file is plain .js, so tsc cannot catch a
            // missing field here: omitting it threw on every monitor-hosted
            // detail render and the ErrorBoundary tore down the whole app.
            agentExecution: (config.agent && config.agent.execution) || {},
            browserEnabled: !(config.browser && config.browser.enabled === false),
          },
        });
      },
      onChanged: function (callback) {
        if (!window.__mockMonitorChangedListeners) window.__mockMonitorChangedListeners = [];
        window.__mockMonitorChangedListeners.push(callback);
        if (!window.__mockFireMonitorChanged) {
          window.__mockFireMonitorChanged = function (rows) {
            window.__mockMonitorRows = rows;
            var snapshot = { rows: rows, generatedAt: new Date().toISOString() };
            var listeners = (window.__mockMonitorChangedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](snapshot); }
          };
        }
        return function () {
          var listeners = window.__mockMonitorChangedListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      // Live output peek. Subscribe-gated in production, so the call log lets a
      // spec assert that a mounted monitor subscribes and an unmounted one stops
      // (the property that keeps main from watching PTY output for nobody).
      __peekSubscribeCalls: [],
      // The session ids each subscribe named (null when it named none), so a spec
      // can assert which rows the renderer asked main to sample.
      __peekWantedCalls: [],
      setPeekSubscribed: function (subscribed, sessionIds) {
        window.electronAPI.monitor.__peekSubscribeCalls.push(subscribed);
        window.electronAPI.monitor.__peekWantedCalls.push(Array.isArray(sessionIds) ? sessionIds.slice() : null);
        return Promise.resolve();
      },
      // Push peeks from a spec with window.__mockFireMonitorPeek({ 's1': ['line'] }).
      onPeek: function (callback) {
        if (!window.__mockMonitorPeekListeners) window.__mockMonitorPeekListeners = [];
        window.__mockMonitorPeekListeners.push(callback);
        if (!window.__mockFireMonitorPeek) {
          window.__mockFireMonitorPeek = function (peeks) {
            var listeners = (window.__mockMonitorPeekListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) { listeners[i](peeks); }
          };
        }
        return function () {
          var listeners = window.__mockMonitorPeekListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    },

    clipboard: {
      readImage: function () { return Promise.resolve('/tmp/kangentic-clipboard/pasted-image-1234567890.png'); },
      // Call log for test assertions (each entry is the PNG byte length the drop
      // path handed over). Reset with window.electronAPI.clipboard.__saveImageCalls.length = 0.
      // Answers with a fixed path, the way main answers a decodable image; a spec
      // that needs the "not an image" null overrides this per page.
      __saveImageCalls: [],
      saveImage: function (pngBytes) {
        window.electronAPI.clipboard.__saveImageCalls.push(pngBytes ? pngBytes.byteLength : 0);
        return Promise.resolve('/tmp/kangentic-clipboard/pasted-image-normalized.png');
      },
      // One transparent pixel, for any path saveImage answers with.
      readSavedImage: function () {
        return Promise.resolve('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
      },
      // Call log for test assertions. Reset with window.electronAPI.clipboard.__writeTextCalls.length = 0.
      __writeTextCalls: [],
      writeText: function (text) {
        window.electronAPI.clipboard.__writeTextCalls.push(text);
        return Promise.resolve();
      },
    },

    search: {
      everything: function (request) {
        // Record the request so specs can assert the mode plumbing (the seeded
        // hits are returned regardless of mode - only the mode wiring is tested).
        if (typeof window !== 'undefined') {
          window.__mockLastSearchRequest = request;
          if (!window.__mockSearchRequests) window.__mockSearchRequests = [];
          window.__mockSearchRequests.push(request);
        }
        return Promise.resolve(searchHits.slice());
      },
    },

    knowledgeGraph: {
      getStatus: function () { return Promise.resolve(Object.assign({}, memoryStatus)); },
      // Fire-and-forget worker warm-up on a Knowledge Graph open. Recorded (one
      // timestamp per call) so a UI test can assert Quick Find never sends it.
      // Not an exact count: StrictMode double-invokes a mount effect, and the
      // second send is a no-op against the worker's memoized init.
      // A prewarm that names a chat also warms that chat's answering session;
      // those are recorded as their own list, chat ids and all.
      prewarm: function (chat) {
        if (typeof window !== 'undefined') {
          if (!window.__mockMemoryPrewarmCalls) window.__mockMemoryPrewarmCalls = [];
          window.__mockMemoryPrewarmCalls.push(Date.now());
          if (chat && chat.chatId) {
            if (!window.__mockAnswerPrewarms) window.__mockAnswerPrewarms = [];
            window.__mockAnswerPrewarms.push({ chatId: chat.chatId, projectId: chat.projectId });
          }
        }
      },
      // The chat's warm session is released; recorded so a UI test can assert
      // X and closing the graph both let it go.
      endChat: function (chatId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockEndChatCalls) window.__mockEndChatCalls = [];
          window.__mockEndChatCalls.push(chatId);
        }
      },
      // The summaries Rebuild would rewrite: those in the seeded status written
      // some other way, which is what main would count and mark.
      rebuildPlan: function () {
        var summaries = memoryStatus && memoryStatus.summaries;
        var summariesToRewrite = 0;
        if (summaries && summaries.choice && summaries.writtenWith) {
          summaries.writtenWith.forEach(function (entry) {
            var same = entry.agent === summaries.choice.agent && entry.model === summaries.choice.model && entry.effort === summaries.choice.effort;
            if (!same) summariesToRewrite += entry.count;
          });
        }
        return Promise.resolve({ summariesToRewrite: summariesToRewrite });
      },
      // Recorded for the Rebuild spec. Global, so it carries no project.
      rebuildIndex: function () {
        if (typeof window !== 'undefined') {
          if (!window.__mockRebuildIndexCalls) window.__mockRebuildIndexCalls = [];
          window.__mockRebuildIndexCalls.push(Date.now());
        }
        return this.rebuildPlan();
      },
      taskSummary: function (projectId, taskId) {
        // Seeded per task id via __mockPreConfigure's memoryTaskSummaries, or
        // the written summary of a __mockTaskReports report, so the graph and
        // the completed task view read one summary; null otherwise, which is
        // what main answers with summaries switched off.
        if (typeof window !== 'undefined') {
          if (!window.__mockTaskSummaryCalls) window.__mockTaskSummaryCalls = [];
          window.__mockTaskSummaryCalls.push({ projectId: projectId, taskId: taskId });
        }
        if (Object.prototype.hasOwnProperty.call(memoryTaskSummaries, taskId)) return Promise.resolve(memoryTaskSummaries[taskId]);
        var seededReport = seededTaskReportSource(taskId);
        var seededState = seededReport && seededReport.summaryState;
        return Promise.resolve(seededState && seededState.kind === 'written' ? seededState.text : null);
      },
      graphSnapshot: function (projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockGraphSnapshotCalls) window.__mockGraphSnapshotCalls = [];
          window.__mockGraphSnapshotCalls.push({ projectId: projectId === undefined ? null : projectId });
        }
        var keyed = projectId ? knowledgeGraphSnapshotsByProject[projectId] : undefined;
        var source = keyed || knowledgeGraphSnapshot;
        return Promise.resolve(source ? JSON.parse(JSON.stringify(source)) : null);
      },
      graphProjects: function () {
        if (typeof window !== 'undefined') {
          window.__mockGraphProjectsCalls = (window.__mockGraphProjectsCalls || 0) + 1;
        }
        return Promise.resolve(JSON.parse(JSON.stringify(knowledgeGraphProjects)));
      },
      refreshGraph: function (projectId) {
        if (typeof window !== 'undefined') {
          if (!window.__mockRefreshGraphCalls) window.__mockRefreshGraphCalls = [];
          window.__mockRefreshGraphCalls.push({ projectId: projectId === undefined ? null : projectId });
        }
        // Main answers with the first build's progress when one runs, else
        // null. A spec sets `window.__mockRefreshGraphResult` to say a first
        // build started; by default nothing runs, as a refresh with no worker.
        var refreshResult = typeof window !== 'undefined' ? window.__mockRefreshGraphResult : undefined;
        return Promise.resolve(refreshResult ? JSON.parse(JSON.stringify(refreshResult)) : null);
      },
      answerFromGraph: function (question, projectId, granularity, requestId, context) {
        if (typeof window !== 'undefined') {
          if (!window.__mockGraphAnswerCalls) window.__mockGraphAnswerCalls = [];
          window.__mockGraphAnswerCalls.push({
            question: question,
            projectId: projectId === undefined ? null : projectId,
            granularity: granularity === undefined ? null : granularity,
            requestId: requestId === undefined ? null : requestId,
            context: context === undefined ? null : JSON.parse(JSON.stringify(context)),
          });
        }
        // Defaults to a FAILURE, deliberately. Ask spawns a real CLI, so a spec
        // that has not said what the agent returns has not set up the case it is
        // testing, and a plausible default answer would let it pass anyway.
        // A spec may set `window.__mockAnswerResultQueue` to answer successive
        // questions differently (a failure, then a retry that works).
        var queued = typeof window !== 'undefined' && Array.isArray(window.__mockAnswerResultQueue)
          ? window.__mockAnswerResultQueue.shift()
          : undefined;
        var settled = queued || knowledgeGraphAnswerResult;
        var result = settled
          ? JSON.parse(JSON.stringify(settled))
          : { ok: false, reason: 'no agent configured' };
        // A spec that sets `window.__mockHoldAnswer` gets the answer held open
        // until it calls `window.__mockReleaseAnswer()`, so it can drive the
        // stream (the related set, searches, text) through
        // `__mockFireAnswerStream` in between, as main does.
        if (typeof window !== 'undefined' && window.__mockHoldAnswer) {
          return new Promise(function (resolve) {
            window.__mockReleaseAnswer = function () { resolve(result); };
          });
        }
        return Promise.resolve(result);
      },
      onGraphChanged: function (callback) {
        if (!window.__mockGraphChangedListeners) window.__mockGraphChangedListeners = [];
        window.__mockGraphChangedListeners.push(callback);
        if (!window.__mockFireGraphChanged) {
          // Drives the push path from a spec: window.__mockFireGraphChanged(id).
          window.__mockFireGraphChanged = function (projectId) {
            var listeners = (window.__mockGraphChangedListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) listeners[i](projectId);
          };
        }
        return function () {
          var listeners = window.__mockGraphChangedListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      onGraphBuildProgress: function (callback) {
        if (!window.__mockGraphBuildProgressListeners) window.__mockGraphBuildProgressListeners = [];
        window.__mockGraphBuildProgressListeners.push(callback);
        if (!window.__mockFireGraphBuildProgress) {
          // Drives a first build's progress from a spec:
          // window.__mockFireGraphBuildProgress(id, { pass, stage, percent }).
          window.__mockFireGraphBuildProgress = function (projectId, progress) {
            var listeners = (window.__mockGraphBuildProgressListeners || []).slice();
            for (var listenerIndex = 0; listenerIndex < listeners.length; listenerIndex++) listeners[listenerIndex](projectId, progress);
          };
        }
        return function () {
          var listeners = window.__mockGraphBuildProgressListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      onAnswerStream: function (callback) {
        if (!window.__mockAnswerStreamListeners) window.__mockAnswerStreamListeners = [];
        window.__mockAnswerStreamListeners.push(callback);
        if (!window.__mockFireAnswerStream) {
          // Drives the streaming path from a spec. A spec that wants to see text
          // arrive before the answer settles fires text events, then resolves
          // the answer: window.__mockFireAnswerStream({ requestId, kind, text }).
          // The requestId is what the store minted; read it back off the last
          // answerFromGraph call.
          window.__mockFireAnswerStream = function (event) {
            var listeners = (window.__mockAnswerStreamListeners || []).slice();
            for (var i = 0; i < listeners.length; i++) listeners[i](event);
          };
        }
        return function () {
          var listeners = window.__mockAnswerStreamListeners || [];
          var index = listeners.indexOf(callback);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    },

    transcripts: {
      get: function (input) {
        var response = null;
        // Test hook: window.__mockTranscriptsGetOverride(input) => response | undefined,
        // for a live-poll test where later calls must return different content
        // than the first (a static transcriptSeeds entry can't vary per call).
        // The override may itself return an explicit `{ unchanged: true, revision }`
        // shape to drive the revision-short-circuit path directly.
        if (typeof window !== 'undefined' && typeof window.__mockTranscriptsGetOverride === 'function') {
          var overridden = window.__mockTranscriptsGetOverride(input);
          if (overridden) response = overridden;
        }
        if (!response) {
          var seed = transcriptSeeds[input.sessionId];
          response = seed || {
            // Default: nothing indexed / no native file for this session.
            sessionId: input.sessionId,
            taskId: null,
            taskTitle: '',
            agentName: '',
            startedAt: new Date().toISOString(),
            sessionStatus: null,
            source: 'none',
            sourcePath: null,
            entries: [],
            degraded: false,
            unavailableReason: 'file_missing',
            sessions: [],
            revision: 0,
          };
        }
        if (response.unchanged === true) return Promise.resolve(response);
        // Only apply the knownRevision short-circuit when the seed/override
        // EXPLICITLY set a numeric revision - most fixtures (and the
        // pre-revision override tests) don't manage revision at all and
        // expect every call to return the full current content, relying on
        // the real client-side transcriptSignature dedup instead. Defaulting
        // an implicit revision to a fixed value would incorrectly make a
        // later poll with a matching knownRevision look "unchanged" forever.
        if (typeof response.revision === 'number') {
          if (input.knownRevision !== undefined && input.knownRevision === response.revision) {
            return Promise.resolve({ unchanged: true, revision: response.revision });
          }
          return Promise.resolve(response);
        }
        return Promise.resolve(Object.assign({}, response, { revision: 0 }));
      },
      // History paging. The sample install records no transcript past the read
      // cap, so nothing ever pages: an honest empty answer, the one the desktop
      // gives once a history file is gone. Test hook:
      // window.__mockTranscriptsPageOverride(input) => response | Promise | undefined,
      // and the same for locate and timeline. Every call is recorded on
      // window.__mockTranscriptPageCalls for assertions.
      page: function (input) {
        if (typeof window !== 'undefined') {
          window.__mockTranscriptPageCalls = window.__mockTranscriptPageCalls || [];
          window.__mockTranscriptPageCalls.push(input);
          if (typeof window.__mockTranscriptsPageOverride === 'function') {
            var overridden = window.__mockTranscriptsPageOverride(input);
            if (overridden) return Promise.resolve(overridden);
          }
        }
        return Promise.resolve({ status: 'unavailable', reason: 'file_missing' });
      },
      locate: function (input) {
        if (typeof window !== 'undefined') {
          window.__mockTranscriptLocateCalls = window.__mockTranscriptLocateCalls || [];
          window.__mockTranscriptLocateCalls.push(input);
          if (typeof window.__mockTranscriptsLocateOverride === 'function') {
            var overridden = window.__mockTranscriptsLocateOverride(input);
            if (overridden) return Promise.resolve(overridden);
          }
        }
        return Promise.resolve({ status: 'not_found' });
      },
      timeline: function (input) {
        if (typeof window !== 'undefined' && typeof window.__mockTranscriptsTimelineOverride === 'function') {
          var overridden = window.__mockTranscriptsTimelineOverride(input);
          if (overridden) return Promise.resolve(overridden);
        }
        return Promise.resolve({ status: 'unavailable', reason: 'file_missing' });
      },
      listSessions: function (taskId, _projectId) {
        // A spec can replace the answer at runtime (hold it, change it) by
        // setting window.__mockTranscriptsListSessionsOverride(taskId). It
        // returns the list or a Promise of it. An answer of undefined, now or
        // once resolved, uses the seeded map. A throw reaches the caller as a
        // rejection, the way a failed invoke does.
        function seededList() {
          var list = transcriptSessionsByTask[taskId];
          return list ? list.slice() : [];
        }
        if (typeof window !== 'undefined' && typeof window.__mockTranscriptsListSessionsOverride === 'function') {
          var override = window.__mockTranscriptsListSessionsOverride;
          return new Promise(function (resolve) { resolve(override(taskId)); })
            .then(function (overriddenList) { return overriddenList || seededList(); });
        }
        return Promise.resolve(seededList());
      },
    },

    browser: {
      captureAndSend: async function (input) {
        browserCaptureCalls.push(input);
        // A held Send is still in flight: the call is logged, the answer waits.
        if (browserCaptureHold) await browserCaptureHold.promise;
        if (browserCaptureFailure) throw new Error(browserCaptureFailure);
        return { filePath: '/mock/captures/capture-' + Date.now() + '.png' };
      },
      // A task's annotation draft, held in memory per task as main holds it on
      // disk. The images are counted, not kept.
      loadAnnotations: async function (taskId) {
        hydrateSeededAnnotationDraft(taskId);
        var draft = browserAnnotationDrafts[taskId];
        return draft ? JSON.parse(JSON.stringify(draft)) : null;
      },
      // A save or a discard is the task's own draft, so a seed read later never replaces it.
      saveAnnotations: async function (taskId, draft) {
        annotationDraftsHydrated[taskId] = true;
        browserAnnotationDrafts[taskId] = JSON.parse(JSON.stringify(draft));
      },
      saveAnnotationCapture: async function () {
        browserAnnotationCaptureCount += 1;
        var hex = (browserAnnotationCaptureCount.toString(16) + '0000000000000000').slice(0, 16);
        return hex;
      },
      discardAnnotations: async function (taskId) {
        annotationDraftsHydrated[taskId] = true;
        delete browserAnnotationDrafts[taskId];
      },
      // projectId is the TASK's project (a popped-out pane outlives a project
      // switch). The mock resolves the project default from it, falling back to
      // the current project the way resolveProjectContext does in main.
      getUrls: async function (taskId, projectId) {
        var lookupId = projectId || currentProjectId;
        var currentProject = projects.find(function (p) { return p.id === lookupId; });
        var overrides = currentProject ? projectConfigs[currentProject.path] : null;
        // Empty string means "no project default" -- mirrors useBrowserUrl's
        // `||` fallthrough and BrowserTab's documented sentinel for cleared
        // overrides (object-utils deepMerge skips `undefined`, so empty
        // string is the only value that survives a clear).
        var projectDefault = (overrides && overrides.browser && overrides.browser.defaultUrl) || null;
        return {
          projectDefault: projectDefault,
          taskOverride: browserUrls[taskId] || null,
        };
      },
      setTaskUrl: async function (taskId, url, projectId) {
        browserUrlProjects[taskId] = projectId || currentProjectId;
        browserUrls[taskId] = url;
      },
      clearTaskUrl: async function (taskId) {
        delete browserUrlProjects[taskId];
        delete browserUrls[taskId];
      },
      // Stub for the Clear Browser Data action in the Browser settings tab.
      // Real impl wipes the persistent partition on the main process; the
      // mock just resolves so the renderer can exercise the success/error
      // toast paths via test-time monkeypatching.
      clearStorage: function () { return Promise.resolve(); },
      // Real impl syncs the worktree jar with the project identity jar in main.
      // The mock resolves instantly so the pane's jar-sync gate opens and every
      // browser-pane spec still mounts (a test can monkeypatch it to a slow
      // promise to exercise the timeout-proceed path).
      ensureJar: function () { return Promise.resolve(); },
      registerPane: function (input) { browserPaneCalls.push({ type: 'register', input: input }); return Promise.resolve(); },
      unregisterPane: function (webContentsId) { browserPaneCalls.push({ type: 'unregister', webContentsId: webContentsId }); return Promise.resolve(); },
      // The user's Close control and the visibility report, recorded in the same
      // log so a spec can assert a close was DELIBERATE (main retires the handle
      // with `user-closed` and stands no lane up) and what the agent would be
      // told about where the pane is.
      closePaneByUser: function (webContentsId) { browserPaneCalls.push({ type: 'user-close', webContentsId: webContentsId }); return Promise.resolve(); },
      setPaneVisibility: function (webContentsId, visibility) { browserPaneCalls.push({ type: 'visibility', webContentsId: webContentsId, visibility: visibility }); return Promise.resolve(); },
      // Ctrl+wheel zoom is applied in the main process and broadcast back.
      // The UI tier has no main process, so the mock just registers the
      // callback and returns a no-op unsubscribe.
      // Records subscribers so a test can fire a zoom broadcast at ONE pane and
      // assert the others ignore it (the payload carries the guest's id because
      // a window can host several panes).
      onZoomChanged: function (callback) {
        browserZoomSubscribers.push(callback);
        return function () {
          const index = browserZoomSubscribers.indexOf(callback);
          if (index >= 0) browserZoomSubscribers.splice(index, 1);
        };
      },
      // Main -> renderer pane open/close pushes, behind the
      // kangentic_browser_open_pane / _close_pane MCP tools. The UI tier has no
      // main process, so a test drives them through the emit helpers below
      // (window.__mockBrowser.emitPaneOpenRequest(projectId, taskId)).
      onPaneOpenRequest: function (callback) {
        browserPaneOpenSubscribers.push(callback);
        return function () {
          const index = browserPaneOpenSubscribers.indexOf(callback);
          if (index >= 0) browserPaneOpenSubscribers.splice(index, 1);
        };
      },
      // Main -> renderer "an agent is driving guest N right now" interval, which
      // is what lets the pane put the user's focus back after a CDP dispatch
      // moves it. Driven from a test via
      // window.__mockBrowser.emitAgentInput(webContentsId, active).
      onAgentInput: function (callback) {
        browserAgentInputSubscribers.push(callback);
        return function () {
          const index = browserAgentInputSubscribers.indexOf(callback);
          if (index >= 0) browserAgentInputSubscribers.splice(index, 1);
        };
      },
      // Main -> renderer "an agent set this guest's viewport" push, behind the
      // pane's viewport chip. Driven from a test via
      // window.__mockBrowser.emitViewportOverride(webContentsId, override|null).
      onViewportOverride: function (callback) {
        browserViewportSubscribers.push(callback);
        return function () {
          const index = browserViewportSubscribers.indexOf(callback);
          if (index >= 0) browserViewportSubscribers.splice(index, 1);
        };
      },
      // The pane element's measured size, which only the renderer can know.
      setPaneWidgetSize: function (webContentsId, width, height) {
        browserPaneCalls.push({ type: 'widget-size', webContentsId: webContentsId, width: width, height: height });
        return Promise.resolve();
      },
      // What the pane asks on registration, for an override set before it
      // mounted. Tests seed it via window.__mockBrowser.seedViewportOverride().
      getViewportOverride: function (webContentsId) {
        return Promise.resolve(browserViewportSeed[webContentsId] || null);
      },
      clearViewportOverride: function (webContentsId) {
        browserPaneCalls.push({ type: 'viewport-clear', webContentsId: webContentsId });
        delete browserViewportSeed[webContentsId];
        browserViewportSubscribers.forEach(function (callback) { callback(webContentsId, null); });
        return Promise.resolve(true);
      },
      // Main -> renderer "these tasks hold their surface offscreen" push, which
      // is what lights the card globe and the Browser pill for a surface no
      // <webview> backs, with whether an agent drives each. Driven via
      // window.__mockBrowser.emitOffscreenSurfaces([{ taskId, driving }, ...]).
      onOffscreenSurfaces: function (callback) {
        browserOffscreenSubscribers.push(callback);
        return function () {
          const index = browserOffscreenSubscribers.indexOf(callback);
          if (index >= 0) browserOffscreenSubscribers.splice(index, 1);
        };
      },
      // The mount-time read, for a surface that was already offscreen before
      // this renderer existed. Seeded via
      // window.__mockBrowser.seedOffscreenSurfaces([{ taskId, driving }, ...]).
      getOffscreenSurfaces: function () {
        return Promise.resolve(browserOffscreenSeed.slice());
      },
      // Main -> renderer "these owners' pages have stopped" push. Driven via
      // window.__mockBrowser.emitCrashedSurfaces({ [ownerKey]: 'out-of-memory' | 'crashed' }).
      onCrashedSurfaces: function (callback) {
        browserCrashedSubscribers.push(callback);
        return function () {
          const index = browserCrashedSubscribers.indexOf(callback);
          if (index >= 0) browserCrashedSubscribers.splice(index, 1);
        };
      },
      getCrashedSurfaces: function () {
        return Promise.resolve(Object.assign({}, browserCrashedSeed));
      },
      closeOffscreenSurface: function (taskId, projectId) {
        browserPaneCalls.push({ type: 'offscreen-close', taskId: taskId, projectId: projectId ?? null });
        const index = browserOffscreenSeed.findIndex(function (surface) { return surface.taskId === taskId; });
        if (index < 0) return Promise.resolve(false);
        browserOffscreenSeed.splice(index, 1);
        const next = browserOffscreenSeed.slice();
        browserOffscreenSubscribers.slice().forEach(function (callback) { callback(next); });
        return Promise.resolve(true);
      },
      // A Command Terminal slot's saved Browser layout, per project and slot,
      // as main's command-terminal-browser-store keeps it. Seed and read through
      // window.__mockBrowser.seedCommandTerminalState / getCommandTerminalStates.
      getCommandTerminalState: function (projectId, slot) {
        const saved = commandTerminalBrowserStates[projectId + '::' + slot];
        return Promise.resolve(saved ? Object.assign({}, saved) : null);
      },
      setCommandTerminalState: function (projectId, slot, state) {
        commandTerminalBrowserStates[projectId + '::' + slot] = Object.assign({}, state);
        browserPaneCalls.push({ type: 'command-terminal-state', projectId: projectId, slot: slot, state: Object.assign({}, state) });
        return Promise.resolve();
      },
      // Main -> renderer "a pane download finished" push, behind the toast.
      // Driven via window.__mockBrowser.emitDownloadDone({fileName, filePath, state}).
      onDownloadDone: function (callback) {
        browserDownloadSubscribers.push(callback);
        return function () {
          const index = browserDownloadSubscribers.indexOf(callback);
          if (index >= 0) browserDownloadSubscribers.splice(index, 1);
        };
      },
      // Main -> renderer push carrying a keystroke the user typed into the guest
      // while an agent was driving it. Main already blocked it from the page.
      onUserKeyDuringDrive: function (callback) {
        browserUserKeySubscribers.push(callback);
        return function () {
          const index = browserUserKeySubscribers.indexOf(callback);
          if (index >= 0) browserUserKeySubscribers.splice(index, 1);
        };
      },
      // Main -> renderer push naming the Mark shortcut (browser.inspect)
      // the user pressed while the guest held keyboard focus.
      // Driven via window.__mockBrowser.emitPaneShortcut(webContentsId, actionId).
      onPaneShortcut: function (callback) {
        browserPaneShortcutSubscribers.push(callback);
        return function () {
          const index = browserPaneShortcutSubscribers.indexOf(callback);
          if (index >= 0) browserPaneShortcutSubscribers.splice(index, 1);
        };
      },
      onPaneCloseRequest: function (callback) {
        browserPaneCloseSubscribers.push(callback);
        return function () {
          const index = browserPaneCloseSubscribers.indexOf(callback);
          if (index >= 0) browserPaneCloseSubscribers.splice(index, 1);
        };
      },
      // A user's link click for a pane in a Browser window of its own. Main
      // relays it to that window; the UI tier has one page, so the call is
      // recorded on window.__popOutNavigations, and it resolves as main does:
      // true only while that owner's Browser pop-out is open
      // (window.__mockFirePopOutChanged).
      navigatePopOut: function (projectId, ownerKey, url) {
        if (typeof window !== 'undefined') {
          window.__popOutNavigations = window.__popOutNavigations || [];
          window.__popOutNavigations.push({ projectId: projectId, ownerKey: ownerKey, url: url });
        }
        const open = popOutOpenKeys.indexOf(popOutKeyOf('browser', { projectId: projectId, taskId: ownerKey })) !== -1;
        return Promise.resolve(open && /^https?:\/\//u.test(String(url)));
      },
      // The pop-out window's side of that relay. A page booted as a Browser
      // pop-out subscribes; a test fires it with
      // window.__mockBrowser.emitNavigateRequest(ownerKey, url).
      onNavigateRequest: function (callback) {
        browserNavigateRequestSubscribers.push(callback);
        return function () {
          const index = browserNavigateRequestSubscribers.indexOf(callback);
          if (index >= 0) browserNavigateRequestSubscribers.splice(index, 1);
        };
      },
      // Main -> renderer push for a mouse back/forward press inside the guest.
      // A real guest consumes the mouse outright, so this channel is the ONLY
      // way those presses reach the renderer; there is no DOM event to simulate
      // instead. Driven via window.__mockBrowser.emitGuestMouseButton(...).
      onGuestMouseButton: function (callback) {
        browserGuestMouseSubscribers.push(callback);
        return function () {
          const index = browserGuestMouseSubscribers.indexOf(callback);
          if (index >= 0) browserGuestMouseSubscribers.splice(index, 1);
        };
      },
    },

    // Platform string. Defaults to 'win32' (matches the most common dev
    // host) but tests can override via window.__mockPlatform set in an
    // addInitScript before page load -- BrowserEmptyState reads this to
    // decide whether to render the WSL hint.
    get platform() {
      return (typeof window !== 'undefined' && window.__mockPlatform) || 'win32';
    },

    // Arch string. Overridden per spec via window.__mockArch; with
    // __mockPlatform: darwin, x64 is an Intel Mac, where the Knowledge Graph
    // reports itself unavailable. The default follows the platform, arm64 on a
    // Mac and x64 elsewhere, so a spec that sets only __mockPlatform: darwin
    // gets the Mac the release mostly ships to, not an Intel one.
    get arch() {
      if (typeof window !== 'undefined' && window.__mockArch) return window.__mockArch;
      return typeof window !== 'undefined' && window.__mockPlatform === 'darwin' ? 'arm64' : 'x64';
    },

    webUtils: {
      getPathForFile: function () { return '/mock/path/file.txt'; },
    },
  };

  // A move is a board write, which main answers with a fresh paused list (a
  // card moved to Done leaves it, one moved between columns changes its column).
  (function wrapTaskMoveForPausedTasks() {
    var originalMove = window.electronAPI.tasks.move;
    window.electronAPI.tasks.move = function () {
      return Promise.resolve(originalMove.apply(this, arguments)).then(function (result) {
        pushMockPausedTasks();
        return result;
      });
    };
  })();

  /**
   * Test hook: reset and inspect the browser-pane mock state. Specs can
   *   - reset() between cases to drop seeded URLs and capture-call logs
   *   - getCaptureCalls() to assert the BrowserCaptureInput payload that
   *     would have been shipped to the agent on Send.
   */
  window.__mockBrowser = {
    reset: function () {
      browserUrls = {};
      browserUrlProjects = {};
      browserCaptureCalls = [];
      browserCaptureFailure = null;
      if (browserCaptureHold) browserCaptureHold.release();
      browserCaptureHold = null;
      browserAnnotationDrafts = {};
      annotationDraftsHydrated = {};
      browserAnnotationCaptureCount = 0;
      browserPaneCalls = [];
      browserZoomSubscribers = [];
      commandTerminalBrowserStates = {};
      // NOT reset: the pane open/close subscribers are registered once by
      // useBrowserPaneRequestBridge at app mount, long before a test calls
      // reset(). Clearing them here would silently unsubscribe the bridge and
      // every emitted push would land nowhere. (The zoom subscribers above are
      // per-pane, so they re-register when a pane remounts.)
      // Also drop any project-level browser default that the empty-state
      // submit path auto-seeded via saveForProject -- otherwise the next
      // test's BrowserPane.useBrowserUrl resolves an effectiveUrl from the
      // previous run and skips the empty state entirely.
      Object.keys(projectConfigs).forEach(function (projectPath) {
        var overrides = projectConfigs[projectPath];
        if (overrides && overrides.browser) {
          delete overrides.browser;
        }
      });
    },
    getCaptureCalls: function () {
      return browserCaptureCalls.slice();
    },
    /** Make every later Send reject with this message until it is set to null. */
    failCaptureWith: function (message) {
      browserCaptureFailure = message || null;
    },
    /** Make every later Send wait, after it is logged, until releaseCapture(). */
    holdCaptureUntilReleased: function () {
      if (browserCaptureHold) return;
      var release;
      var promise = new Promise(function (resolve) { release = resolve; });
      browserCaptureHold = { promise: promise, release: release };
    },
    /** Let a held Send land and stop holding the next ones. */
    releaseCapture: function () {
      if (!browserCaptureHold) return;
      browserCaptureHold.release();
      browserCaptureHold = null;
    },
    /** The task's saved annotation draft, as main would read it back. */
    getAnnotationDraft: function (taskId) {
      var draft = browserAnnotationDrafts[taskId];
      return draft ? JSON.parse(JSON.stringify(draft)) : null;
    },
    seedAnnotationDraft: function (taskId, draft) {
      browserAnnotationDrafts[taskId] = JSON.parse(JSON.stringify(draft));
    },
    getPaneCalls: function () {
      return browserPaneCalls.slice();
    },
    seedTaskUrl: function (taskId, url) {
      browserUrls[taskId] = url;
    },
    /** The project a task URL was last saved against (null if never saved). */
    getTaskUrlProject: function (taskId) {
      return browserUrlProjects[taskId] || null;
    },
    /** Fire the main-process zoom broadcast at a specific guest. */
    emitZoomChanged: function (factor, webContentsId) {
      browserZoomSubscribers.slice().forEach(function (callback) {
        callback(factor, webContentsId);
      });
    },
    /**
     * Fire main's guest mouse back/forward push. `at` defaults to now, and is
     * the MAIN-side clock the renderer measures tap-vs-hold against - pass an
     * explicit pair to model a hold without actually waiting.
     */
    emitGuestMouseButton: function (webContentsId, button, phase, at) {
      browserGuestMouseSubscribers.slice().forEach(function (callback) {
        callback({
          webContentsId: webContentsId,
          button: button,
          phase: phase,
          at: typeof at === 'number' ? at : Date.now(),
        });
      });
    },
    /** Fire main's "open this task's Browser pane" push (kangentic_browser_open_pane).
     *  `purpose` is 'for-user' or 'own-work'; omitted, the push reads as for-user. */
    emitPaneOpenRequest: function (projectId, taskId, purpose) {
      browserPaneOpenSubscribers.slice().forEach(function (callback) {
        callback(projectId, taskId, purpose);
      });
    },
    /** Fire main's "close these Browser panes" push (kangentic_browser_close_pane). */
    emitPaneCloseRequest: function (projectId, taskIds) {
      browserPaneCloseSubscribers.slice().forEach(function (callback) {
        callback(projectId, taskIds);
      });
    },
    /** Fire main's relay of a link the user clicked in the main window, as a
     *  Browser pop-out window receives it (navigatePopOut on the other side). */
    emitNavigateRequest: function (ownerKey, url) {
      browserNavigateRequestSubscribers.slice().forEach(function (callback) {
        callback(ownerKey, url);
      });
    },
    /** Fire main's "an agent is driving this guest" interval edge. Pass true to
     *  arm the pane's focus guard and false to end the drive. `reason` rides the
     *  active edge: the line the agent gave in open_pane, shown as "Agent is <reason>". */
    emitAgentInput: function (webContentsId, active, reason) {
      browserAgentInputSubscribers.slice().forEach(function (callback) {
        callback(webContentsId, active, reason === undefined ? null : reason);
      });
    },
    /** Fire main's "an agent set this guest's viewport" push. Pass null to
     *  clear it. Only the pane whose guest id matches should react. */
    emitViewportOverride: function (webContentsId, override) {
      browserViewportSubscribers.slice().forEach(function (callback) {
        callback(webContentsId, override);
      });
    },
    /** Seed an override so a pane that mounts LATER finds one on registration,
     *  which is the pop-out case the push alone cannot cover. */
    seedViewportOverride: function (webContentsId, override) {
      browserViewportSeed[webContentsId] = override;
    },
    /** Fire main's "these tasks hold their surface offscreen" push. Pass the
     *  WHOLE set of { taskId, driving }, as main does: an empty array means none. */
    emitOffscreenSurfaces: function (surfaces) {
      browserOffscreenSeed = surfaces.slice();
      browserOffscreenSubscribers.slice().forEach(function (callback) {
        callback(surfaces.slice());
      });
    },
    /** Seed the set a renderer reads on mount, for a surface that was already
     *  offscreen before this renderer existed (a reload, or an HMR update). */
    seedOffscreenSurfaces: function (surfaces) {
      browserOffscreenSeed = surfaces.slice();
    },
    /** Fire main's "these owners' pages have stopped" push. Pass the WHOLE map,
     *  as main does: an empty object means none. */
    emitCrashedSurfaces: function (surfaces) {
      browserCrashedSeed = Object.assign({}, surfaces);
      browserCrashedSubscribers.slice().forEach(function (callback) {
        callback(Object.assign({}, surfaces));
      });
    },
    /** Seed a Command Terminal slot's saved Browser layout, as a restart finds it. */
    seedCommandTerminalState: function (projectId, slot, state) {
      commandTerminalBrowserStates[projectId + '::' + slot] = Object.assign({}, state);
    },
    /** Every saved Command Terminal Browser layout, keyed `<projectId>::<slot>`. */
    getCommandTerminalStates: function () {
      return JSON.parse(JSON.stringify(commandTerminalBrowserStates));
    },
    /** Fire main's "a pane download finished" push. */
    emitDownloadDone: function (download) {
      browserDownloadSubscribers.slice().forEach(function (callback) {
        callback(download);
      });
    },
    /** Fire main's "the user typed into the guest mid-drive" push, carrying
     *  already-encoded terminal bytes. */
    emitUserKeyDuringDrive: function (webContentsId, data) {
      browserUserKeySubscribers.slice().forEach(function (callback) {
        callback(webContentsId, data);
      });
    },
    /** Fire main's "a tool shortcut was pressed in the guest" push. */
    emitPaneShortcut: function (webContentsId, actionId) {
      browserPaneShortcutSubscribers.slice().forEach(function (callback) {
        callback(webContentsId, actionId);
      });
    },
  };

  /**
   * Test hook: inspect the pop-out engine's open/close/focus call log. This hook
   * is only for asserting which verb a trigger (an app rail item, PopOutButton)
   * called. To simulate a surface actually detaching or its window closing, fire
   * window.__mockFirePopOutChanged below - it drives the real popOut:changed
   * push, so the renderer's own side effects run. (Older specs poke
   * window.__zustandStores.popOut directly, which mirrors the store but skips
   * those effects.)
   */
  /**
   * Test hook: simulate a task detail being hosted in a DIFFERENT renderer (the
   * detached Agent Monitor). Real main filters this per recipient and pushes it;
   * the mock is one renderer, so a test drives it directly.
   *
   * Pass `[{ projectId, taskId }]` to claim, `[]` to hand it back.
   */
  window.__mockSetRemoteDetailOwners = function (owners) {
    var listeners = (window.__mockDetailRemoteOwnerListeners || []).slice();
    for (var i = 0; i < listeners.length; i++) listeners[i](owners);
  };

  window.__mockPopOut = {
    reset: function () {
      popOutCalls = [];
      popOutPrewarmCalls = [];
      popOutOpenResult = true;
      // The open SET is reset too, not just the call log: a shared-page suite
      // that fires a push would otherwise leave a surface reported as detached
      // for every later test in the file. Registered onChanged subscribers are
      // deliberately NOT dropped - App.tsx subscribes once at mount, so
      // clearing them would silently make every later push a no-op.
      popOutOpenKeys = [];
    },
    getCalls: function () {
      return popOutCalls.slice();
    },
    /** What the page asked main to keep warm, as { kind, wanted } in order. */
    getPrewarmCalls: function () {
      return popOutPrewarmCalls.slice();
    },
    /** Seed what popOut.open resolves: false = the maxInstances cap refused. */
    setOpenResult: function (value) {
      popOutOpenResult = value;
    },
    /**
     * Adopt this page as main adopts a warm pop-out window: store the
     * descriptor where getDescriptor() reads it, then answer every pending
     * awaitAdoption() with it and the seed the adopting open carried, if any.
     * A later ask of this page resolves with the same descriptor and seed, as
     * main answers every ask of the page that was loading at adoption.
     */
    adopt: function (descriptor, seed) {
      popOutAdoptedDescriptor = descriptor;
      window.electronAPI.popOut.descriptor = descriptor;
      var waiters = popOutAdoptionWaiters;
      popOutAdoptionWaiters = [];
      popOutLoadedPageSeed = seed;
      waiters.forEach(function (resolve) { resolve({ descriptor: descriptor, seed: seed }); });
    },
  };

  /**
   * Test hook: fire main's popOut:changed push with the given open-instance-key
   * set, e.g. window.__mockFirePopOutChanged(['changes:p1:t1']) to detach a
   * task's Changes view and then ([]) to close that window.
   *
   * Drives the REAL renderer path (App.tsx's onChanged subscription), not just
   * the pop-out store, which is what makes the push's side effects observable -
   * closing a `changes` window leaves its in-app panel closed rather than
   * reclaiming the split. Also updates what listOpen() resolves, so the
   * mount-time loadOpen() cannot land afterwards and undo the pushed set.
   *
   * Deliberately not cleared by __mockPopOut.reset(): App.tsx subscribes once at
   * mount, and dropping the subscriber would silently make every later push a
   * no-op.
   */
  window.__mockFirePopOutChanged = function (openInstanceKeys) {
    popOutOpenKeys = (openInstanceKeys || []).slice();
    popOutChangedSubscribers.slice().forEach(function (callback) {
      callback(popOutOpenKeys.slice());
    });
  };

  /**
   * Test hook: inspect window.electronAPI.window.* call log (minimize/
   * maximize/close), e.g. to assert PopOutWindowFrame's Escape handler called
   * (or did not call) window.close() without a real OS window.
   */
  window.__mockWindowControls = {
    reset: function () {
      windowControlCalls = [];
    },
    getCalls: function () {
      return windowControlCalls.slice();
    },
  };

  /**
   * Expose mock internals for test state pre-configuration.
   * Called from addInitScript before React mounts to set up complex scenarios
   * (e.g. tasks with sessions, activity state, usage data).
   */
  window.__mockPreConfigure = function (fn) {
    var result = fn({
      projects: projects,
      projectGroups: projectGroups,
      tasks: tasks,
      archivedTasks: archivedTasks,
      swimlanes: swimlanes,
      automations: automations,
      automationRuns: automationRuns,
      sessions: sessions,
      backlogTasks: backlogTasks,
      activityCache: activityCache,
      activityReasonCache: activityReasonCache,
      messageTrailCache: messageTrailCache,
      activityStatsCache: activityStatsCache,
      eventCache: eventCache,
      summaryCache: summaryCache,
      taskReportCache: taskReportCache,
      taskLastMessages: taskLastMessages,
      taskRunFacts: taskRunFacts,
      // The report the mock derives from a seeded summary, for a test that
      // holds the derivation to its summary.
      buildTaskReport: buildMockTaskReport,
      projectConfigs: projectConfigs,
      // The GLOBAL app config object, mutable in place. Seeds a starting value for a
      // key the renderer reads back (e.g. a persisted window layout blob). Safe to
      // mutate here because set()/setSync() only reassign `config` later, and get()
      // returns whatever the current reference holds.
      config: config,
      uuid: uuid,
      now: now,
      DEFAULT_SWIMLANES: DEFAULT_SWIMLANES,
    });
    if (result && result.currentProjectId !== undefined) {
      currentProjectId = result.currentProjectId;
    }
    if (result && Array.isArray(result.searchHits)) {
      searchHits = result.searchHits;
    }
    if (result && result.memoryStatus && typeof result.memoryStatus === 'object') {
      memoryStatus = result.memoryStatus;
    }
    if (result && result.knowledgeGraphSnapshot && typeof result.knowledgeGraphSnapshot === 'object') {
      knowledgeGraphSnapshot = result.knowledgeGraphSnapshot;
    }
    if (result && Array.isArray(result.knowledgeGraphProjects)) {
      knowledgeGraphProjects = result.knowledgeGraphProjects;
    }
    if (result && result.memoryTaskSummaries && typeof result.memoryTaskSummaries === 'object') {
      memoryTaskSummaries = result.memoryTaskSummaries;
    }
    if (result && result.knowledgeGraphSnapshotsByProject && typeof result.knowledgeGraphSnapshotsByProject === 'object') {
      knowledgeGraphSnapshotsByProject = result.knowledgeGraphSnapshotsByProject;
    }
    if (result && result.knowledgeGraphAnswerResult && typeof result.knowledgeGraphAnswerResult === 'object') {
      knowledgeGraphAnswerResult = result.knowledgeGraphAnswerResult;
    }
    if (result && result.transcriptSeeds && typeof result.transcriptSeeds === 'object') {
      Object.assign(transcriptSeeds, result.transcriptSeeds);
    }
    if (result && result.transcriptSessionsByTask && typeof result.transcriptSessionsByTask === 'object') {
      Object.assign(transcriptSessionsByTask, result.transcriptSessionsByTask);
    }
  };

  /**
   * IPC call counter. Wraps the channels that warm-switch assertions care
   * about: anything fetched by App.tsx's project-switch effect or by
   * session-store.syncSessions. Tests reset and read via
   * `window.__resetIpcCallCounts()` / `window.__getIpcCallCounts()`.
   *
   * Intentionally narrow scope: only the channels we want to assert "zero
   * traffic on warm switch" against. Wrapping every channel would create
   * incidental coupling between unrelated tests and the counter.
   */
  (function installIpcCounter() {
    var counts = {};
    window.__getIpcCallCounts = function () {
      return Object.assign({}, counts);
    };
    window.__resetIpcCallCounts = function () {
      for (var key in counts) {
        if (counts.hasOwnProperty(key)) delete counts[key];
      }
    };

    var watched = [
      ['tasks', 'list'],
      ['tasks', 'listArchived'],
      ['tasks', 'listArchivedPreview'],
      ['swimlanes', 'list'],
      ['backlog', 'list'],
      ['config', 'get'],
      ['config', 'getGlobal'],
      ['sessions', 'list'],
      ['sessions', 'getUsage'],
      ['sessions', 'getActivity'],
      ['sessions', 'getActivityReasons'],
      ['sessions', 'getEventsCache'],
      ['sessions', 'getMessageTrails'],
    ];
    watched.forEach(function (pair) {
      var namespace = pair[0];
      var method = pair[1];
      var ns = window.electronAPI[namespace];
      if (!ns) return;
      var original = ns[method];
      if (typeof original !== 'function') return;
      ns[method] = function () {
        var label = namespace + '.' + method;
        counts[label] = (counts[label] || 0) + 1;
        return original.apply(ns, arguments);
      };
    });
  })();
})();
