import { randomBytes } from 'node:crypto';

/**
 * A new OpenCode 2 session id, made the way OpenCode makes its own
 * (`Identifier.descending` in `packages/schema/src/identifier.ts` at v2.4.5,
 * prefixed `ses_` by `packages/schema/src/session-id.ts`): `ses_`, then 12 hex
 * digits of the bitwise NOT of `milliseconds * 0x1000 + counter` over 48 bits,
 * then 14 random base-62 characters. The NOT makes a newer id sort before an
 * older one, so a session Kangentic names sits in OpenCode's newest-first lists
 * where one OpenCode named at the same moment would.
 *
 * A V2 TUI given `--session` with an id no session has opens a new session
 * under it (`openCodeTakesNewSessionId`), so Kangentic knows the id from the start.
 */
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const RANDOM_LENGTH = 14;

let lastTimestamp = 0;
let counter = 0;

export function mintOpenCodeSessionId(timestamp = Date.now()): string {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter += 1;
  const value = ~(BigInt(timestamp) * 0x1000n + BigInt(counter));
  let time = '';
  for (let index = 0; index < 6; index += 1) {
    time += Number((value >> BigInt(40 - 8 * index)) & 0xffn).toString(16).padStart(2, '0');
  }
  const random = Array.from(randomBytes(RANDOM_LENGTH), (byte) => BASE62[byte % 62]).join('');
  return `ses_${time}${random}`;
}
