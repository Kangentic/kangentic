import { useLayoutEffect, useState, type RefObject } from 'react';
import { chooseCollapseStep } from '../board/toolbar-collapse';
import { BREADCRUMB_STEP_COUNT, CRUMB_STEP_ATTRIBUTE, breadcrumbNameRoom, breadcrumbStepAttributes } from './workflow-breadcrumb';

/**
 * The breadcrumb's collapse step, measured as the board toolbar measures its
 * own (`toolbar-collapse.ts`), because "Workflows" and a project's name change
 * width by language and by project, so no fixed container width holds.
 *
 * The name chip is the one child of the header's left group that gives ground,
 * like the toolbar's search. Each step is tried on the live group with every
 * child at its content width: what the group then takes, less the chip, is that
 * step's cost. A resize picks the least collapsed step that leaves the chip
 * `breadcrumbNameRoom` of its own width. The first crumb's word goes first
 * (its icon stays), then the Workflows word.
 *
 * It also reports whether the first crumb's word is cut at its cap, so its tip
 * shows only while the word is not whole on screen.
 */

/** The first crumb's word, which the measurement reads for truncation. */
export const CRUMB_ORIGIN_WORD_ATTRIBUTE = 'data-crumb-origin-word';
/** The name chip, the one child the measurement subtracts. */
export const CRUMB_NAME_ATTRIBUTE = 'data-crumb-name';

function applyStepAttributes(nav: HTMLElement, step: number): void {
  for (const [name, value] of Object.entries(breadcrumbStepAttributes(step))) {
    if (value === undefined) nav.removeAttribute(name);
    else nav.setAttribute(name, value);
  }
}

interface Measurement {
  costs: number[];
  nameRoom: number;
  originCut: boolean;
}

function measure(nav: HTMLElement, group: HTMLElement): Measurement {
  const name = nav.querySelector<HTMLElement>(`[${CRUMB_NAME_ATTRIBUTE}]`);
  const originWord = nav.querySelector<HTMLElement>(`[${CRUMB_ORIGIN_WORD_ATTRIBUTE}]`);
  const costs: number[] = [];
  let nameWidth = 0;
  group.style.flex = 'none';
  group.style.width = 'max-content';
  try {
    for (let step = 0; step < BREADCRUMB_STEP_COUNT; step += 1) {
      applyStepAttributes(nav, step);
      nameWidth = name ? name.getBoundingClientRect().width : 0;
      costs.push(Math.ceil(group.getBoundingClientRect().width - nameWidth));
    }
    applyStepAttributes(nav, 0);
    const originCut = originWord !== null && originWord.scrollWidth > originWord.clientWidth;
    return { costs, nameRoom: breadcrumbNameRoom(nameWidth), originCut };
  } finally {
    group.style.flex = '';
    group.style.width = '';
  }
}

export function useBreadcrumbCollapse(navRef: RefObject<HTMLElement | null>): { step: number; originCut: boolean } {
  const [step, setStep] = useState(0);
  const [originCut, setOriginCut] = useState(false);

  useLayoutEffect(() => {
    const nav = navRef.current;
    const group = nav?.parentElement ?? null;
    if (!nav || !group) return;
    let measurement: Measurement | null = null;

    const choose = (): void => {
      if (!measurement) return;
      const style = getComputedStyle(group);
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      setStep(chooseCollapseStep(measurement.costs, group.clientWidth - padding, measurement.nameRoom));
    };
    const remeasure = (): void => {
      const rendered = Number(nav.getAttribute(CRUMB_STEP_ATTRIBUTE) ?? '0');
      try {
        measurement = measure(nav, group);
      } finally {
        applyStepAttributes(nav, rendered);
      }
      setOriginCut(measurement.originCut);
      choose();
    };

    remeasure();
    const resizeObserver = new ResizeObserver(choose);
    resizeObserver.observe(group);
    // Content only (a name, a count, the lifecycle button): the attributes a
    // step sets are not watched, so a measurement never triggers another.
    const mutationObserver = new MutationObserver(remeasure);
    mutationObserver.observe(group, { childList: true, characterData: true, subtree: true });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [navRef]);

  return { step, originCut };
}
