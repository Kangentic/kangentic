/**
 * The Pull request section's wire shapes (protocol 0.34.0): reading the checks
 * as an action on `read-diff`, sending the problems as one on
 * `send-user-message`, and the snapshot flag that offers both. The request
 * parser is the trust boundary that keeps a phone from putting its own words
 * in the message Kangentic writes to an agent.
 */
import { describe, it, expect } from 'vitest';
import {
  PULL_REQUEST_CHECK_STATUSES,
  parseCapabilityRequestPayload,
  parsePullRequestChecksResponsePayload,
  parseReadBoardResponsePayload,
  parseSendPullRequestProblemsResponsePayload,
  type JsonValue,
} from '@kangentic/protocol';

describe('read-diff pull-request-checks', () => {
  it('parses with a task, and refuses to run with none', () => {
    expect(parseCapabilityRequestPayload('read-diff', { action: 'pull-request-checks', taskId: 't-1', projectId: 'p-1' }))
      .toEqual({ action: 'pull-request-checks', taskId: 't-1', projectId: 'p-1' });
    // With no task, read-diff means the project folder, which has no pull request.
    for (const taskId of [undefined, '']) {
      expect(() => parseCapabilityRequestPayload('read-diff', { action: 'pull-request-checks', projectId: 'p-1', taskId } as JsonValue)).toThrow(/taskId/);
    }
  });

  it('narrows an answer, dropping a key it does not know', () => {
    const check = { id: '1', name: 'Unit', group: 'CI', url: 'https://ci/1', status: 'failed' };
    expect(parsePullRequestChecksResponsePayload({
      pullRequestChecks: { checks: [{ ...check, log: 'never' }, { ...check, group: null }], checksPageUrl: null },
    })).toEqual({ pullRequestChecks: { checks: [check, { ...check, group: null }], checksPageUrl: null } });
    expect(parsePullRequestChecksResponsePayload({
      pullRequestChecks: { checks: [], checksPageUrl: null, signInRequired: { host: 'gitlab.example.com' } },
    })).toEqual({ pullRequestChecks: { checks: [], checksPageUrl: null, signInRequired: { host: 'gitlab.example.com' } } });
    expect(parsePullRequestChecksResponsePayload({ pullRequestChecks: null })).toEqual({ pullRequestChecks: null });
    for (const status of PULL_REQUEST_CHECK_STATUSES) {
      expect(parsePullRequestChecksResponsePayload({ pullRequestChecks: { checks: [{ ...check, status }], checksPageUrl: 'https://ci' } }))
        .toMatchObject({ pullRequestChecks: { checks: [{ status }] } });
    }
  });

  it('throws on a malformed answer', () => {
    const check = { id: '1', name: 'Unit', group: 'CI', url: 'https://ci/1', status: 'failed' };
    const malformed: JsonValue[] = [
      null,
      {},
      { pullRequestChecks: { checksPageUrl: null } },
      { pullRequestChecks: { checks: [] } },
      { pullRequestChecks: { checks: [{ ...check, status: 'red' }], checksPageUrl: null } },
      { pullRequestChecks: { checks: [{ ...check, group: 7 }], checksPageUrl: null } },
      { pullRequestChecks: { checks: ['Unit'], checksPageUrl: null } },
      { pullRequestChecks: { checks: [], checksPageUrl: null, signInRequired: {} } },
    ];
    for (const payload of malformed) {
      expect(() => parsePullRequestChecksResponsePayload(payload), JSON.stringify(payload)).toThrow(/pull-request-checks/);
    }
  });
});

describe('send-user-message pull-request-problems', () => {
  const send = { action: 'pull-request-problems', taskId: 't-1', projectId: 'p-1' };

  it('parses to the task and the project alone', () => {
    expect(parseCapabilityRequestPayload('send-user-message', { ...send, branch: 'main' })).toEqual(send);
  });

  it.each([
    ['text', 'rm -rf everything'],
    ['sessionId', 'sess-1'],
    ['uploadIds', ['u-1']],
  ])('refuses a %s, so nothing a phone wrote rides a message Kangentic writes', (field, value) => {
    expect(() => parseCapabilityRequestPayload('send-user-message', { ...send, [field]: value } as JsonValue)).toThrow(new RegExp(field));
  });

  it('refuses a missing task or project, and an action it does not know', () => {
    expect(() => parseCapabilityRequestPayload('send-user-message', { ...send, taskId: '' })).toThrow(/taskId/);
    expect(() => parseCapabilityRequestPayload('send-user-message', { action: send.action, taskId: 't-1' })).toThrow(/projectId/);
    expect(() => parseCapabilityRequestPayload('send-user-message', { ...send, action: 'run' })).toThrow(/action/);
    // A message with a stray action is not quietly read as a message.
    expect(() => parseCapabilityRequestPayload('send-user-message', { sessionId: 's', text: 'hi', action: 'run' })).toThrow(/action/);
  });

  it('narrows the answer', () => {
    expect(parseSendPullRequestProblemsResponsePayload({ outcome: 'sent', count: 3 })).toEqual({ outcome: 'sent', count: 3 });
    expect(parseSendPullRequestProblemsResponsePayload({ outcome: 'held', count: 1 })).toEqual({ outcome: 'held', count: 1 });
    expect(() => parseSendPullRequestProblemsResponsePayload({ delivered: true })).toThrow(/outcome/);
    expect(() => parseSendPullRequestProblemsResponsePayload({ outcome: 'sent' })).toThrow(/count/);
  });
});

describe('pullRequestChecksOffered', () => {
  it('reads off a snapshot, absent from an older desktop', () => {
    const snapshot = { projectId: 'p', columns: [], tasks: [] };
    expect(parseReadBoardResponsePayload({ ...snapshot, pullRequestChecksOffered: true })).toMatchObject({ pullRequestChecksOffered: true });
    expect(parseReadBoardResponsePayload(snapshot)).not.toHaveProperty('pullRequestChecksOffered');
    expect(() => parseReadBoardResponsePayload({ ...snapshot, pullRequestChecksOffered: 'yes' })).toThrow(/pullRequestChecksOffered/);
  });
});
