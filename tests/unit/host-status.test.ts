/**
 * The connection state a host row and a project chip show (#913). A link that keeps retrying is promoted
 * to "unreachable" after a while; a link that comes up clears it. Fake timers, no ssh.
 *
 * What a user loses if it breaks: a chip that says "reconnecting" forever for a host that is off, or one
 * that cries "unreachable" for a blip, or a stale state left on a host that was removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostStatusBook, REFUSAL_AFTER_HELLO_MS } from '../../src/main/remote/host-status';
import { HOST_CONNECTION_NOT_UP, hostHeldByAnotherInstallation, hostHeldSentence, ownerLabelHoldingHost } from '../../src/shared/remote/host-held';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function makeBook(unreachableAfterMs = 20_000) {
  const changes: string[] = [];
  const book = new HostStatusBook({ unreachableAfterMs, onChange: (hostId) => changes.push(hostId), now: () => Date.now() });
  return { book, changes };
}

describe('a host that connects', () => {
  it('reads connected, with no timer left running', () => {
    const { book } = makeBook();

    book.set('h1', 'connecting');
    book.set('h1', 'connected');
    vi.advanceTimersByTime(60_000);

    expect(book.get('h1')?.state).toBe('connected');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a host that does not come up', () => {
  it('is reconnecting at first, then unreachable once the outage has lasted, keeping the link\'s own words', () => {
    const { book } = makeBook(20_000);

    book.set('h1', 'reconnecting', 'ssh: connect to host lab port 22: Connection timed out');
    vi.advanceTimersByTime(19_000);
    expect(book.get('h1')?.state).toBe('reconnecting');

    vi.advanceTimersByTime(2_000);
    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: 'ssh: connect to host lab port 22: Connection timed out' });
  });

  it('says the connection has not come up when the outage never names a reason', () => {
    const { book } = makeBook(20_000);

    book.set('h1', 'connecting');
    vi.advanceTimersByTime(21_000);

    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: HOST_CONNECTION_NOT_UP });
  });

  it('reads the other computer\'s name out of the helper\'s English sentence', () => {
    expect(ownerLabelHoldingHost('This host is in use by another Kangentic installation (OTHER-PC).')).toBe('OTHER-PC');
    expect(ownerLabelHoldingHost('ssh: connect to host lab port 22: Connection timed out')).toBeNull();
  });

  it('reads a name with its own parentheses whole from the sentence the helper builds, bare or wrapped by the link', () => {
    const sentence = hostHeldSentence('PC (work)');

    expect(ownerLabelHoldingHost(sentence)).toBe('PC (work)');
    expect(ownerLabelHoldingHost(`the peer hung up: ${sentence}`)).toBe('PC (work)');
    expect(hostHeldByAnotherInstallation(sentence)).toBe(true);
    expect(hostHeldByAnotherInstallation(`the peer hung up: ${sentence}`)).toBe(true);
    expect(hostHeldByAnotherInstallation('ssh: connect to host lab port 22: Connection timed out')).toBe(false);
  });

  it('does not restart the clock when the link flips between connecting and reconnecting: it is one outage', () => {
    const { book } = makeBook(20_000);

    book.set('h1', 'connecting');
    vi.advanceTimersByTime(10_000);
    book.set('h1', 'reconnecting');
    vi.advanceTimersByTime(11_000);

    expect(book.get('h1')?.state).toBe('unreachable');
  });

  it('stays unreachable through the link\'s later redials, taking each new reason, until it connects', () => {
    const { book } = makeBook(20_000);
    book.noteLink('h1', 'reconnecting', 'Connection timed out');
    vi.advanceTimersByTime(21_000);
    const since = book.get('h1')?.since;
    expect(book.get('h1')?.state).toBe('unreachable');

    // The link fails its next try, as it does every few seconds of one outage.
    book.noteLink('h1', 'reconnecting', 'No route to host');
    vi.advanceTimersByTime(5_000);
    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: 'No route to host', since });

    book.noteLink('h1', 'connected', null);
    expect(book.get('h1')?.state).toBe('connected');
  });

  it('shows a Reconnect the user asked for as connecting, even from unreachable', () => {
    const { book } = makeBook(20_000);
    book.noteLink('h1', 'reconnecting', 'Connection timed out');
    vi.advanceTimersByTime(21_000);

    book.set('h1', 'connecting');

    expect(book.get('h1')?.state).toBe('connecting');
  });

  it('is cleared the moment the link connects, and a second outage starts a fresh clock', () => {
    const { book } = makeBook(20_000);
    book.set('h1', 'reconnecting');
    vi.advanceTimersByTime(25_000);
    expect(book.get('h1')?.state).toBe('unreachable');

    book.set('h1', 'connected');
    expect(book.get('h1')?.state).toBe('connected');

    book.set('h1', 'reconnecting');
    vi.advanceTimersByTime(10_000);
    expect(book.get('h1')?.state).toBe('reconnecting');
  });

  it('keeps the explanation a failed setup step gave, which is unreachable at once', () => {
    const { book } = makeBook();

    book.set('h1', 'unreachable', 'Permission denied (publickey).');

    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: 'Permission denied (publickey).' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('announcing changes', () => {
  it('tells the listener once per change, and not for the same state and words again', () => {
    const { book, changes } = makeBook();

    book.set('h1', 'connected');
    book.set('h1', 'connected');
    book.set('h1', 'connected', 'now with words');
    book.set('h2', 'connecting');

    expect(changes).toEqual(['h1', 'h1', 'h2']);
  });

  it('stamps the time of the last STATE change, not of a change of words alone', () => {
    const { book } = makeBook();
    vi.setSystemTime(new Date('2026-11-03T10:00:00.000Z'));
    book.set('h1', 'reconnecting', 'first');
    vi.setSystemTime(new Date('2026-11-03T10:00:05.000Z'));
    book.set('h1', 'reconnecting', 'second');

    expect(book.get('h1')?.since).toBe('2026-11-03T10:00:00.000Z');
    expect(book.get('h1')?.detail).toBe('second');
  });
});

describe('a host another installation is using', () => {
  const refusal = 'the peer hung up: This host is in use by another Kangentic installation (OTHER-PC).';
  const sentence = 'This host is in use by another Kangentic installation (OTHER-PC).';

  it('is unreachable the moment the helper refuses, and a hello after that does not wipe the sentence', () => {
    const { book } = makeBook(20_000);

    // The first hello lands before any refusal, so the row does connect for that one frame.
    book.noteLink('h1', 'reconnecting', null);
    book.noteLink('h1', 'connected', null);
    expect(book.get('h1')?.state).toBe('connected');

    book.noteLink('h1', 'reconnecting', refusal);
    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: sentence });
    expect(vi.getTimerCount()).toBe(0);

    // The next hello is the helper accepting the handshake, and the refusal is the next frame.
    book.noteLink('h1', 'connected', null);
    expect(book.get('h1')?.state).toBe('unreachable');
    vi.advanceTimersByTime(REFUSAL_AFTER_HELLO_MS - 1);
    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: sentence });

    book.noteLink('h1', 'reconnecting', refusal);
    vi.advanceTimersByTime(REFUSAL_AFTER_HELLO_MS);
    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: sentence });
    expect(vi.getTimerCount()).toBe(0);

    // The other side let go. The hello stands, and the row connects once the wait is over.
    book.noteLink('h1', 'connected', null);
    vi.advanceTimersByTime(REFUSAL_AFTER_HELLO_MS);
    expect(book.get('h1')).toMatchObject({ state: 'connected', detail: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stays held when the link drops with no reason during the wait, since that hello did not stand', () => {
    const { book } = makeBook(20_000);
    book.noteLink('h1', 'reconnecting', refusal);
    book.noteLink('h1', 'connected', null);

    // No reason, so the held sentence stays as the detail and only ending the wait keeps the row unreachable.
    book.noteLink('h1', 'reconnecting', null);
    vi.advanceTimersByTime(REFUSAL_AFTER_HELLO_MS);

    expect(book.get('h1')).toMatchObject({ state: 'unreachable', detail: sentence });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still waits out an ordinary hang-up', () => {
    const { book } = makeBook(20_000);

    book.noteLink('h1', 'reconnecting', 'the peer hung up: the helper is shutting down');
    vi.advanceTimersByTime(19_000);

    expect(book.get('h1')?.state).toBe('reconnecting');
  });

  it('lets a Reconnect the user asked for replace the sentence, and dropping the host leaves no timer', () => {
    const { book } = makeBook(20_000);
    book.noteLink('h1', 'reconnecting', refusal);
    book.noteLink('h1', 'connected', null);

    book.set('h1', 'connecting');
    vi.advanceTimersByTime(REFUSAL_AFTER_HELLO_MS);
    expect(book.get('h1')?.state).toBe('connecting');

    book.remove('h1');
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(book.get('h1')).toBeUndefined();
  });
});

describe('a host that is removed', () => {
  it('leaves no state and no pending timer behind', () => {
    const { book } = makeBook();
    book.set('h1', 'reconnecting');

    book.remove('h1');
    vi.advanceTimersByTime(60_000);

    expect(book.get('h1')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
