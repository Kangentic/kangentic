/**
 * The reason a host row shows (#913), in the session's language. What a user loses if it breaks: the
 * helper's "in use by another installation" refusal shown without the other computer's name, shown in
 * English to a translated UI, or ssh's own words altered.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { i18n } from '@lingui/core';
import { describeHostLinkDetail } from '../../src/renderer/i18n/host-status-copy';
import { activateLocale } from '../../src/renderer/i18n/catalogs';
import { HOST_CONNECTION_NOT_UP, hostHeldSentence } from '../../src/shared/remote/host-held';

describe('describeHostLinkDetail in English', () => {
  it('has nothing to say when the link gave no reason', () => {
    expect(describeHostLinkDetail(null)).toBeNull();
  });

  it('passes an ssh error through unchanged', () => {
    const sshError = 'ssh: connect to host lab port 22: Connection timed out';

    expect(describeHostLinkDetail(sshError)).toBe(sshError);
  });

  it('keeps the other computer\'s name in the held sentence, bare or wrapped by the link', () => {
    const sentence = hostHeldSentence('Build box');

    expect(describeHostLinkDetail(sentence)).toBe('This host is in use by another Kangentic installation (Build box).');
    expect(describeHostLinkDetail(`the peer hung up: ${sentence}`)).toBe('This host is in use by another Kangentic installation (Build box).');
  });

  it('keeps a name with its own parentheses whole', () => {
    expect(describeHostLinkDetail(hostHeldSentence('PC (work)'))).toContain('(PC (work))');
  });

  it('says the connection has not come up for the status book\'s own words', () => {
    expect(describeHostLinkDetail(HOST_CONNECTION_NOT_UP)).toBe('The connection has not come up.');
  });
});

describe('describeHostLinkDetail in another language', () => {
  afterAll(() => {
    i18n.activate('en');
  });

  it('translates the held sentence and keeps the name', async () => {
    await activateLocale('zh-CN');
    expect(i18n.locale).toBe('zh-CN');

    const described = describeHostLinkDetail(hostHeldSentence('Build box'));

    expect(described).toContain('Build box');
    expect(described).not.toContain('in use by another Kangentic installation');
  });
});
