import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';

/**
 * Why a board can't be reached yet. A status Import Tasks shows resolves these with
 * main's `translateText`; a refusal an adapter throws resolves them with `englishText`.
 */

export function notConnectedMessage(service: string): MessageDescriptor {
  return msg`Not connected to ${{ service }}.`;
}

export function rejectedTokenMessage(service: string): MessageDescriptor {
  return msg`${{ service }} rejected the saved token.`;
}
