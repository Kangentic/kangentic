/**
 * How a request the pty host did not answer is classified: the error or its
 * `cause` one level down, by type and never by message. A reap's failure report
 * sends the result as a fixed word.
 */

import { describe, it, expect } from 'vitest';
import { PtyHostExitedError, PtyHostTimeoutError, hostRequestCauseOf } from '../../src/main/pty/host/pty-host-request-errors';
import { hostFailureCodeOf } from '../../src/main/pty/task-reap-failure-report';

describe('hostRequestCauseOf and hostFailureCodeOf', () => {
  const cases: Array<{ name: string; error: unknown; cause: 'host_timeout' | 'host_exited' | null; code: string }> = [
    { name: 'a timeout', error: new PtyHostTimeoutError('exec'), cause: 'host_timeout', code: 'host_timeout' },
    { name: 'a host that exited', error: new PtyHostExitedError(), cause: 'host_exited', code: 'host_exited' },
    { name: 'a plain error', error: new Error('The pty host did not answer exec in time'), cause: null, code: 'host_error' },
    { name: 'a timeout wrapped as a cause', error: new Error('x', { cause: new PtyHostTimeoutError('exec') }), cause: 'host_timeout', code: 'host_timeout' },
    { name: 'an exit wrapped as a cause', error: new Error('x', { cause: new PtyHostExitedError() }), cause: 'host_exited', code: 'host_exited' },
    { name: 'a timeout two levels down', error: new Error('x', { cause: new Error('y', { cause: new PtyHostTimeoutError('exec') }) }), cause: null, code: 'host_error' },
    { name: 'null', error: null, cause: null, code: 'host_error' },
    { name: 'undefined', error: undefined, cause: null, code: 'host_error' },
  ];

  for (const { name, error, cause, code } of cases) {
    it(`reads ${name}`, () => {
      expect(hostRequestCauseOf(error)).toBe(cause);
      expect(hostFailureCodeOf(error)).toBe(code);
    });
  }
});
