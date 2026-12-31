/**
 * Which text of the design guide an agent holds (#1510). A conversation gets the guide once, so its copy
 * can be older than the guide in effect. Each copy names its version, a change sends that version back,
 * and `kangentic_design_guide` refuses one made from an older copy.
 */
import { createHash } from 'node:crypto';

const VERSION_LENGTH = 8;

/** The key a guide's text is recorded under: a SHA-256 of the text as sent. */
export function designGuideKey(guide: string): string {
  return createHash('sha256').update(guide.trim()).digest('hex');
}

/** The short form an agent reads and passes back as `guideVersion`. */
export function designGuideVersion(guide: string): string {
  return designGuideKey(guide).slice(0, VERSION_LENGTH);
}
