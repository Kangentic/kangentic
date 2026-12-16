import { describe, it, expect, vi } from 'vitest';
import type { ArtifactPublishEndedEvent, LocalArtifact } from '../../src/shared/types';
import type { LocalArtifactStore } from '../../src/main/artifacts/local/local-artifact-store';
import {
  AGENT_BUSY_PUBLISHING,
  ALREADY_PUBLISHING,
  NO_PUBLISHING_AGENT,
  PUBLISH_DEADLINE_MS,
  PUBLISH_LINK_GRACE_MS,
  createArtifactPublisher,
  type ArtifactPublisherDeps,
  type BoundPublish,
  type PublishRequest,
  type UnfinishedPage,
} from '../../src/main/artifacts/local/artifact-publish';
import type { PublishBuild } from '../../src/main/artifacts/local/publish-build';

/**
 * A Publish (#1370 [85]): the owner asks the Design agent to publish one
 * version, and the link it answers with becomes the artifact's page. Each
 * case is a way the owner would be left with a spinner that never ends, a
 * link on the wrong artifact, or a second page where one was meant.
 */

const PAGE = 'https://claude.ai/public/artifacts/0000aaaa-1111-2222-3333-444455556666';
const OTHER_PAGE = 'https://claude.ai/public/artifacts/7777cccc-1111-2222-3333-444455556666';

function artifact(overrides: Partial<LocalArtifact> = {}): LocalArtifact {
  return {
    id: 'art000000001',
    taskId: 'task-1',
    name: 'Pricing page',
    kind: 'page',
    original: null,
    versions: [{ number: 1, savedAt: '2026-12-08T00:00:00.000Z', bytes: 10 }, { number: 2, savedAt: '2026-12-09T00:00:00.000Z', bytes: 10 }],
    nextVersion: 3,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

/** What was written for the agent: one upload, unless a case says otherwise. */
function built(overrides: Partial<PublishBuild> = {}): PublishBuild {
  return { form: 'page', files: ['index.html'], previousUrl: null, calls: { lines: ['CALL ONE'], resultsToUpdate: 1, resultsToCreate: 1 }, ...overrides };
}

/** A canvas: made empty, then filled by one upload. */
const CANVAS = built({ form: 'canvas', files: ['project/canvas.json'], calls: { lines: ['CREATE', 'UPLOAD'], resultsToUpdate: 1, resultsToCreate: 2 } });

interface Rig {
  publisher: ReturnType<typeof createArtifactPublisher>;
  pastes: { sessionId: string; payload: string }[];
  bound: BoundPublish[];
  ended: ArtifactPublishEndedEvent[];
  reports: string[];
  /** Each failure the publisher reported as ending with no link, with what the publish tool did. */
  noLinkReports: string[];
  clock: { now: number };
  /** Release the paste the publisher is waiting on. */
  confirmPaste: () => void;
  /** Run every timer due by now. */
  advance: (ms: number) => void;
  request: (overrides?: Partial<PublishRequest>) => PublishRequest;
}

function rig(options: { holdPaste?: boolean; pasteFails?: Error; bindFails?: Error; stored?: LocalArtifact; shownButtons?: string[] } = {}): Rig {
  const clock = { now: 1_000 };
  const timers: { at: number; run: () => void; handle: number }[] = [];
  let nextHandle = 1;
  const pastes: Rig['pastes'] = [];
  const bound: BoundPublish[] = [];
  const ended: ArtifactPublishEndedEvent[] = [];
  const reports: string[] = [];
  const noLinkReports: string[] = [];
  let releasePaste: () => void = () => undefined;
  const deps: ArtifactPublisherDeps = {
    now: () => clock.now,
    setTimer: (run, delayMs) => {
      const handle = nextHandle++;
      timers.push({ at: clock.now + delayMs, run, handle });
      return handle;
    },
    clearTimer: (handle) => {
      const index = timers.findIndex((timer) => timer.handle === handle);
      if (index >= 0) timers.splice(index, 1);
    },
    submit: async (sessionId, payload) => {
      pastes.push({ sessionId, payload });
      if (options.pasteFails) throw options.pasteFails;
      if (options.holdPaste) await new Promise<void>((resolve) => { releasePaste = resolve; });
    },
    briefFor: () => 'Only draw.',
    briefed: () => undefined,
    accountOf: () => 'account-1',
    taskTitleOf: () => 'Redesign the checkout',
    buttonShown: (projectId, taskId, artifactId, version) => (options.shownButtons ?? []).includes(`${projectId}:${taskId}:${artifactId}:${version}`),
    bind: async (publish) => {
      if (options.bindFails) throw options.bindFails;
      bound.push(publish);
    },
    ended: (event) => ended.push(event),
    report: (_error, stage) => reports.push(stage),
    reportNoLink: (sessionId, failure, publishTool) => noLinkReports.push(`${sessionId} ${failure} ${publishTool}`),
  };
  const store = { get: vi.fn(async () => options.stored ?? artifact()) } as unknown as LocalArtifactStore;
  return {
    publisher: createArtifactPublisher(deps),
    pastes,
    bound,
    ended,
    reports,
    noLinkReports,
    clock,
    confirmPaste: () => releasePaste(),
    advance: (ms) => {
      clock.now += ms;
      for (const timer of [...timers].sort((left, right) => left.at - right.at)) {
        if (timer.at > clock.now || !timers.includes(timer)) continue;
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    },
    request: (overrides = {}) => ({
      projectId: 'project-1',
      taskId: 'task-1',
      artifactId: 'art000000001',
      version: 2,
      store,
      build: async () => built(),
      designAgentSession: async () => 'design-1',
      inTurn: (paste) => paste(),
      ...overrides,
    }),
  };
}

/** Let the bind's promise settle. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('asking for a Publish', () => {
  it('is refused, with nothing pasted, when the Design agent cannot publish or none is set', async () => {
    const test = rig();
    await expect(test.publisher.publish(test.request({ build: null }))).rejects.toThrow(NO_PUBLISHING_AGENT);
    await expect(test.publisher.publish(test.request({ designAgentSession: async () => null }))).rejects.toThrow(NO_PUBLISHING_AGENT);
    expect(test.pastes).toEqual([]);
  });

  it('is refused for a version the artifact no longer has', async () => {
    const test = rig();
    await expect(test.publisher.publish(test.request({ version: 5 }))).rejects.toThrow('That version is gone.');
    expect(test.pastes).toEqual([]);
  });

  it('pastes the fixed request into the Design agent and shows as running until it ends', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    expect(test.pastes).toHaveLength(1);
    expect(test.pastes[0].sessionId).toBe('design-1');
    expect(test.pastes[0].payload).toContain('pressed Publish on v2 of the local artifact "Pricing page"');
    expect(test.pastes[0].payload).toContain('CALL ONE');
    expect(test.publisher.publishing('project-1', 'task-1')).toEqual([{ artifactId: 'art000000001', version: 2 }]);
    expect(test.publisher.publishing('project-1', 'task-2')).toEqual([]);
  });

  it('refuses a second Publish of the same artifact, and another while the agent publishes one', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    await expect(test.publisher.publish(test.request())).rejects.toThrow(ALREADY_PUBLISHING);
    await expect(test.publisher.publish(test.request({ artifactId: 'art000000002' }))).rejects.toThrow(AGENT_BUSY_PUBLISHING);
    expect(test.pastes).toHaveLength(1);
  });

  it('forgets a Publish whose paste failed, so the next press can ask again', async () => {
    const test = rig({ pasteFails: new Error('paste failed') });
    await expect(test.publisher.publish(test.request())).rejects.toThrow('paste failed');
    expect(test.publisher.publishing('project-1', 'task-1')).toEqual([]);
    expect(test.ended).toEqual([]);
  });
});

describe('writing the files first', () => {
  it('shows as running while they are written, and ends with nothing asked when they cannot be', async () => {
    const test = rig();
    let failBuild: (error: Error) => void = () => undefined;
    const publishing = test.publisher.publish(test.request({ build: () => new Promise((_resolve, reject) => { failBuild = reject; }) }));
    await settled();
    expect(test.publisher.publishing('project-1', 'task-1')).toHaveLength(1);
    failBuild(new Error('The boards could not be drawn.'));
    await expect(publishing).rejects.toThrow('The boards could not be drawn.');
    expect(test.publisher.publishing('project-1', 'task-1')).toEqual([]);
    expect(test.pastes).toEqual([]);
  });

  it('takes no link and no turn end from before the request went in', async () => {
    const test = rig();
    let finishBuild: (build: PublishBuild) => void = () => undefined;
    const publishing = test.publisher.publish(test.request({ build: () => new Promise((resolve) => { finishBuild = resolve; }) }));
    await settled();
    test.publisher.onLinks('design-1', [OTHER_PAGE]);
    test.publisher.onTurnEnded('design-1', null);
    finishBuild(built());
    await publishing;
    test.advance(PUBLISH_LINK_GRACE_MS * 2);
    expect(test.ended).toEqual([]);
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.bound.map((publish) => publish.url)).toEqual([PAGE]);
  });

  it('lets a note sent meanwhile go first, and the end of that note\'s turn is not its own', async () => {
    const test = rig();
    let finishBuild: (build: PublishBuild) => void = () => undefined;
    let noteIn: () => void = () => undefined;
    // The note holds the agent's turn when the files are done.
    const note = new Promise<void>((resolve) => { noteIn = resolve; });
    const publishing = test.publisher.publish(test.request({
      build: () => new Promise((resolve) => { finishBuild = resolve; }),
      inTurn: async (paste) => { await note; await paste(); },
    }));
    await settled();
    const noteTurnStartedAt = test.clock.now;
    finishBuild(built());
    await settled();
    expect(test.pastes).toEqual([]);
    test.publisher.onLinks('design-1', [OTHER_PAGE]);
    test.clock.now += 1_000;
    noteIn();
    await publishing;
    expect(test.pastes).toHaveLength(1);
    test.publisher.onTurnEnded('design-1', noteTurnStartedAt);
    test.advance(PUBLISH_LINK_GRACE_MS * 2);
    expect(test.ended).toEqual([]);
    expect(test.bound).toEqual([]);
  });

  it('pastes nothing when its agent exits while the request waits its turn', async () => {
    const test = rig();
    let turnCame: () => void = () => undefined;
    const turn = new Promise<void>((resolve) => { turnCame = resolve; });
    const publishing = test.publisher.publish(test.request({ inTurn: async (paste) => { await turn; await paste(); } }));
    await settled();
    test.publisher.onSessionGone('design-1');
    turnCame();
    await publishing;
    expect(test.pastes).toEqual([]);
    expect(test.ended).toEqual([expect.objectContaining({ failure: 'agent-exited' })]);
  });

  it('asks nothing of an agent that exited while they were written', async () => {
    const test = rig();
    let finishBuild: (build: PublishBuild) => void = () => undefined;
    const publishing = test.publisher.publish(test.request({ build: () => new Promise((resolve) => { finishBuild = resolve; }) }));
    await settled();
    test.publisher.onSessionGone('design-1');
    finishBuild(built());
    await publishing;
    expect(test.pastes).toEqual([]);
    expect(test.ended).toEqual([expect.objectContaining({ failure: 'agent-exited' })]);
  });
});

// The first link of a canvas is the empty one its type was made with.
describe('a Publish of several uploads', () => {
  it('ends once the last one is in, not at the first link', async () => {
    const test = rig();
    await test.publisher.publish(test.request({ build: async () => CANVAS }));
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.ended).toEqual([]);
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'published', url: PAGE })]);
    expect(test.bound).toEqual([expect.objectContaining({ form: 'canvas', files: ['project/canvas.json'] })]);
  });

  it('needs no create to update the canvas it made before', async () => {
    const test = rig();
    await test.publisher.publish(test.request({ build: async () => ({ ...CANVAS, previousUrl: PAGE }) }));
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'published', url: PAGE })]);
  });

  it('that stops halfway fails, and the next try is handed the page it left to fill', async () => {
    const test = rig();
    const handed: (UnfinishedPage | null)[] = [];
    const build: PublishRequest['build'] = async (_artifact, unfinished) => {
      handed.push(unfinished);
      return { ...CANVAS, previousUrl: unfinished?.url ?? null };
    };
    await test.publisher.publish(test.request({ build }));
    test.publisher.onLinks('design-1', [PAGE]);
    test.publisher.onTurnEnded('design-1', test.clock.now);
    test.advance(PUBLISH_LINK_GRACE_MS);
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'failed', failure: 'no-link' })]);
    expect(test.noLinkReports).toEqual(['design-1 no-link unfinished']);
    expect(test.bound).toEqual([]);

    await test.publisher.publish(test.request({ build }));
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.bound.map((publish) => publish.url)).toEqual([PAGE]);

    // Filled, so a later publish goes by the artifact's own record.
    await test.publisher.publish(test.request({ build }));
    expect(handed).toEqual([null, { url: PAGE, form: 'canvas', files: ['project/canvas.json'] }, null]);
  });
});

describe('the link', () => {
  it('becomes the artifact\'s page, on the account the session ran on, and never a task link', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    expect(test.publisher.isPublishLink('design-1', PAGE)).toBe(true);
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.bound).toEqual([expect.objectContaining({ artifactId: 'art000000001', version: 2, url: PAGE, accountId: 'account-1' })]);
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'published', url: PAGE, version: 2, artifactName: 'Pricing page', taskTitle: 'Redesign the checkout', buttonShown: false })]);
    expect(test.publisher.publishing('project-1', 'task-1')).toEqual([]);
    // The agent's reply quoting the link, read later from its transcript, adds no task link either.
    expect(test.publisher.isPublishLink('design-1', PAGE)).toBe(true);
    expect(test.publisher.isPublishLink('design-1', OTHER_PAGE)).toBe(false);
  });

  it('says when a window shows the Publish button for that version, so the end raises no toast', async () => {
    const test = rig({ shownButtons: ['project-1:task-1:art000000001:2'] });
    await test.publisher.publish(test.request());
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'published', buttonShown: true })]);
  });

  it('counts even when it arrives before the paste is confirmed', async () => {
    const test = rig({ holdPaste: true });
    const publishing = test.publisher.publish(test.request());
    await settled();
    test.publisher.onLinks('design-1', [PAGE]);
    test.confirmPaste();
    await publishing;
    await settled();
    expect(test.ended.map((event) => event.outcome)).toEqual(['published']);
    // Nothing armed after the fact: no deadline fires later.
    test.advance(PUBLISH_DEADLINE_MS * 2);
    expect(test.ended).toHaveLength(1);
  });

  it('ignores a tracker\'s link, which no publish tool makes, and leaves it to the task', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    const issue = 'https://github.com/example/project/issues/12';
    expect(test.publisher.isPublishLink('design-1', issue)).toBe(false);
    test.publisher.onLinks('design-1', [issue]);
    expect(test.publisher.publishing('project-1', 'task-1')).toHaveLength(1);
  });

  it.each([
    'https://claude.ai/artifact/AbCdEf123456',
    'https://claude.ai/code/artifact/0000aaaa-1111-2222-3333-444455556666',
  ])('takes the shape the publish tool answers with: %s', async (link) => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.publisher.onLinks('design-1', [link]);
    await settled();
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'published', url: link })]);
  });

  it('keeps the page a republish updated, when the agent reports it with others', async () => {
    const test = rig();
    await test.publisher.publish(test.request({ build: async () => built({ previousUrl: PAGE }) }));
    test.publisher.onLinks('design-1', [OTHER_PAGE, PAGE]);
    await settled();
    expect(test.bound[0].url).toBe(PAGE);
  });

  it('that cannot be written ends the Publish as failed and is reported', async () => {
    const test = rig({ bindFails: new Error('disk full') });
    await test.publisher.publish(test.request());
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'failed', failure: 'not-saved' })]);
    expect(test.reports).toEqual(['bind']);
  });
});

describe('a Publish with no link', () => {
  it('fails once the turn that read the request ends and a grace passes with no link', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.clock.now += 5_000;
    test.publisher.onTurnEnded('design-1', test.clock.now - 4_000);
    test.advance(PUBLISH_LINK_GRACE_MS - 1);
    expect(test.ended).toEqual([]);
    test.advance(1);
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'failed', failure: 'no-link' })]);
  });

  it('is published by a link that lands within the grace after the turn end', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.publisher.onTurnEnded('design-1', test.clock.now);
    test.advance(PUBLISH_LINK_GRACE_MS / 2);
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    test.advance(PUBLISH_LINK_GRACE_MS);
    expect(test.ended.map((event) => event.outcome)).toEqual(['published']);
  });

  it('waits past the end of a turn the agent was already in when the request arrived', async () => {
    const test = rig();
    const begunBefore = test.clock.now - 30_000;
    await test.publisher.publish(test.request());
    test.publisher.onTurnEnded('design-1', begunBefore);
    test.advance(PUBLISH_LINK_GRACE_MS * 2);
    expect(test.ended).toEqual([]);
  });

  it('fails after the grace when the request\'s own turn ended before its paste was confirmed', async () => {
    const test = rig({ holdPaste: true });
    const publishing = test.publisher.publish(test.request());
    await settled();
    test.publisher.onTurnEnded('design-1', test.clock.now);
    test.confirmPaste();
    await publishing;
    test.advance(PUBLISH_LINK_GRACE_MS);
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'failed', failure: 'no-link' })]);
  });

  it('fails when the Design agent\'s session ends', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.publisher.onSessionGone('design-1');
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'failed', failure: 'agent-exited' })]);
    expect(test.publisher.isPublishLink('design-1', PAGE)).toBe(false);
  });

  it('fails when nothing answers by the deadline', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.advance(PUBLISH_DEADLINE_MS);
    expect(test.ended).toEqual([expect.objectContaining({ outcome: 'failed', failure: 'timed-out' })]);
  });

  // The agent may still be publishing the first one, so its link would land on the second artifact.
  it('takes no other Publish from that agent until the turn it timed out in ends', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.advance(PUBLISH_DEADLINE_MS);

    const second = test.request({ artifactId: 'art000000002' });
    await expect(test.publisher.publish(second)).rejects.toThrow(AGENT_BUSY_PUBLISHING);
    test.publisher.onLinks('design-1', [PAGE]);
    expect(test.bound).toEqual([]);

    test.publisher.onTurnEnded('design-1', test.clock.now - PUBLISH_DEADLINE_MS);
    await test.publisher.publish(second);
    expect(test.pastes).toHaveLength(2);
  });

  // The link comes from Claude's Artifact tool result, a contract no test of ours can run. When it
  // changes, these reports are how we hear of it: each says what the tool did while the Publish waited.
  it('reports a no-link failure with what the publish tool did', async () => {
    const quiet = rig();
    await quiet.publisher.publish(quiet.request());
    quiet.publisher.onTurnEnded('design-1', quiet.clock.now);
    quiet.advance(PUBLISH_LINK_GRACE_MS);
    expect(quiet.noLinkReports).toEqual(['design-1 no-link not_seen']);

    const ranBare = rig();
    await ranBare.publisher.publish(ranBare.request());
    ranBare.publisher.onPublishWithoutLink('design-1');
    ranBare.publisher.onTurnEnded('design-1', ranBare.clock.now);
    ranBare.advance(PUBLISH_LINK_GRACE_MS);
    expect(ranBare.noLinkReports).toEqual(['design-1 no-link no_link']);

    const unknownSite = rig();
    await unknownSite.publisher.publish(unknownSite.request());
    unknownSite.publisher.onLinks('design-1', ['https://example.com/page']);
    unknownSite.advance(PUBLISH_DEADLINE_MS);
    expect(unknownSite.noLinkReports).toEqual(['design-1 timed-out unrecognised_link']);
  });

  it('reports nothing for a publish that worked, an agent someone stopped, or a link it could not save', async () => {
    const published = rig();
    await published.publisher.publish(published.request());
    published.publisher.onPublishWithoutLink('design-1');
    published.publisher.onLinks('design-1', [PAGE]);
    await settled();
    published.advance(PUBLISH_DEADLINE_MS);

    const exited = rig();
    await exited.publisher.publish(exited.request());
    exited.publisher.onSessionGone('design-1');

    const unsaved = rig({ bindFails: new Error('disk full') });
    await unsaved.publisher.publish(unsaved.request());
    unsaved.publisher.onLinks('design-1', [PAGE]);
    await settled();

    expect([...published.noLinkReports, ...exited.noLinkReports, ...unsaved.noLinkReports]).toEqual([]);
  });

  it('reports an agent that died under a Publish, with what its tool had done, and still ends it once', async () => {
    const died = rig();
    await died.publisher.publish(died.request());
    died.publisher.onPublishWithoutLink('design-1');
    died.publisher.onSessionGone('design-1', true);
    died.publisher.onSessionGone('design-1', true);
    expect(died.noLinkReports).toEqual(['design-1 agent-exited no_link']);
    expect(died.ended).toEqual([expect.objectContaining({ failure: 'agent-exited' })]);
  });

  it('marks nothing for a session with no Publish waiting', async () => {
    const test = rig();
    test.publisher.onPublishWithoutLink('design-1');
    await test.publisher.publish(test.request());
    test.advance(PUBLISH_DEADLINE_MS);
    expect(test.noLinkReports).toEqual(['design-1 timed-out not_seen']);
  });

  it('ends once: a link after a failure binds nothing', async () => {
    const test = rig();
    await test.publisher.publish(test.request());
    test.publisher.onSessionGone('design-1');
    test.publisher.onLinks('design-1', [PAGE]);
    await settled();
    expect(test.bound).toEqual([]);
    expect(test.ended).toHaveLength(1);
  });
});
