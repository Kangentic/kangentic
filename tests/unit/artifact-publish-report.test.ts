/**
 * The two info reports local artifacts send (#1370): a Publish that ended with
 * no link, and a Design agent resume the agent turned down. Each tells us an
 * agent CLI contract changed that no test of ours can run, without sending a
 * link, a title, an id or anything the agent wrote, and without a report per
 * occurrence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ reportHandledMessage: vi.fn((..._args: unknown[]) => true) }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledMessage: mocks.reportHandledMessage }));

import { reportPublishWithoutLink, resetPublishWithoutLinkReports } from '../../src/main/artifacts/local/artifact-publish-report';
import { reportDesignAgentResumeRejected, resetDesignAgentResumeReports } from '../../src/main/artifacts/design-agent-resume-report';

beforeEach(() => {
  mocks.reportHandledMessage.mockReset();
  mocks.reportHandledMessage.mockReturnValue(true);
  resetPublishWithoutLinkReports();
  resetDesignAgentResumeReports();
});

// The fresh start after a rejected resume hides it from the person; this is how we hear an agent's resume by id broke.
describe('a Design agent resume the agent turned down', () => {
  it('sends a fixed message tagged with the agent, the cause and the place, once per tag set', () => {
    reportDesignAgentResumeRejected({ agent: 'claude', cause: 'no_conversation', place: 'ssh' });
    reportDesignAgentResumeRejected({ agent: 'claude', cause: 'no_conversation', place: 'ssh' });
    reportDesignAgentResumeRejected({ agent: 'claude', cause: 'exited', place: 'local' });
    expect(mocks.reportHandledMessage.mock.calls).toEqual([
      ['Design agent resume rejected', { agent: 'claude', resume_cause: 'no_conversation', cli_place: 'ssh' }, ['design-agent-resume-rejected', 'claude', 'no_conversation', 'ssh']],
      ['Design agent resume rejected', { agent: 'claude', resume_cause: 'exited', cli_place: 'local' }, ['design-agent-resume-rejected', 'claude', 'exited', 'local']],
    ]);
  });

  it('never throws into the fresh start that follows', () => {
    mocks.reportHandledMessage.mockImplementationOnce(() => { throw new Error('sentry down'); });
    expect(() => reportDesignAgentResumeRejected({ agent: 'claude', cause: 'exited', place: 'local' })).not.toThrow();
  });
});

describe('a Publish that ended with no link', () => {
  it('sends a fixed message tagged with the failure, the agent and what its publish tool did', () => {
    reportPublishWithoutLink({ failure: 'no-link', agent: 'claude', publishTool: 'no_link' });
    expect(mocks.reportHandledMessage).toHaveBeenCalledWith(
      'Artifact publish ended with no link',
      { publish_failure: 'no-link', agent: 'claude', publish_tool: 'no_link' },
      ['artifact-publish-no-link', 'no-link', 'claude', 'no_link'],
    );
  });

  it('names an agent that died under the Publish as its own failure', () => {
    reportPublishWithoutLink({ failure: 'agent-exited', agent: 'claude', publishTool: 'not_seen' });
    expect(mocks.reportHandledMessage.mock.calls).toEqual([[
      'Artifact publish ended with no link',
      { publish_failure: 'agent-exited', agent: 'claude', publish_tool: 'not_seen' },
      ['artifact-publish-no-link', 'agent-exited', 'claude', 'not_seen'],
    ]]);
  });

  it('is sent once per tag set in a run, and again for a different one', () => {
    reportPublishWithoutLink({ failure: 'no-link', agent: 'claude', publishTool: 'no_link' });
    reportPublishWithoutLink({ failure: 'no-link', agent: 'claude', publishTool: 'no_link' });
    reportPublishWithoutLink({ failure: 'timed-out', agent: 'claude', publishTool: 'not_seen' });
    expect(mocks.reportHandledMessage).toHaveBeenCalledTimes(2);
  });

  it('tries again later when error reporting was off the first time', () => {
    mocks.reportHandledMessage.mockReturnValueOnce(false);
    reportPublishWithoutLink({ failure: 'no-link', agent: 'claude', publishTool: 'not_seen' });
    reportPublishWithoutLink({ failure: 'no-link', agent: 'claude', publishTool: 'not_seen' });
    expect(mocks.reportHandledMessage).toHaveBeenCalledTimes(2);
  });

  it('never throws into the Publish it follows', () => {
    mocks.reportHandledMessage.mockImplementationOnce(() => { throw new Error('sentry down'); });
    expect(() => reportPublishWithoutLink({ failure: 'no-link', agent: 'claude', publishTool: 'no_link' })).not.toThrow();
  });
});
