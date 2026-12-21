/**
 * The id a note on an artifact goes by (#1510), so an agent can say which note its design guide
 * rule comes from. It is made from the note itself, so nothing stores it: main makes it again from
 * the notes an artifact's record keeps, and an id nobody sent matches none.
 */

import { createHash } from 'node:crypto';

export function noteIdOf(artifactId: string, text: string): string {
  return createHash('sha256').update(`${artifactId}\n${text.trim()}`).digest('hex').slice(0, 8);
}
