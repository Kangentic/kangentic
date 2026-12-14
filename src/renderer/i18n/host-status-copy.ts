import { msg } from '@lingui/core/runtime-macro';
import { HOST_CONNECTION_NOT_UP, ownerLabelHoldingHost } from '../../shared/remote/host-held';
import { translateText } from './translate';

/**
 * The reason a host row shows, in the session's language. The helper and the status book
 * keep the English sentence, because that is what the link matches. Any other reason is
 * ssh's or the helper's own words and stays as written.
 *
 * The occupied sentence is built here, not at module load: its placeholder is the other
 * computer's name, and that name exists only once a reason arrives.
 */
export function describeHostLinkDetail(detail: string | null): string | null {
  if (detail === null) return null;
  const ownerName = ownerLabelHoldingHost(detail);
  if (ownerName !== null) {
    return translateText(msg`This host is in use by another Kangentic installation (${{ ownerName }}).`);
  }
  if (detail === HOST_CONNECTION_NOT_UP) {
    return translateText(msg`The connection has not come up.`);
  }
  return detail;
}
