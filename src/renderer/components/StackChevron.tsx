import { ChevronDown } from 'lucide-react';

/**
 * The mark a card link pill draws when it stands for several links (#1349):
 * a chevron after the first link's name, in the pill's own color. One link's
 * click opens that link; a stack's click opens a menu of them, and the chevron
 * is what every menu button in the app draws. There is no count: the pill's tip
 * and its menu say how many.
 *
 * It replaced #1317's sheet past the pill's right edge, which read as a second,
 * broken control and took 4px from the pill's share of the row. The chevron
 * sits inside the pill, so a stacked pill is as wide as the pill beside it.
 *
 * `data-stacked-pill` marks a stack for tests.
 */
export function StackChevron() {
  return <ChevronDown size={12} aria-hidden="true" className="flex-shrink-0" data-stacked-pill />;
}
