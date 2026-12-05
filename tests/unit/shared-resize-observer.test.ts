import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The shared ResizeObserver behind the board card's PR pill (#1330). A board
 * has hundreds of cards, so every pill must share one observer, and one
 * subscriber's failure must not starve the rest. What a user loses if this
 * goes: a pill that never re-fits when its column resizes, or every card's
 * pill freezing because one callback threw.
 */

const reportRendererFailure = vi.fn();
vi.mock('../../src/renderer/utils/renderer-failure', () => ({ reportRendererFailure }));

type EntryCallback = (entries: Array<{ target: Element }>) => void;

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observe = vi.fn();
  unobserve = vi.fn();
  constructor(public readonly deliver: EntryCallback) {
    FakeResizeObserver.instances.push(this);
  }
}

function fakeElement(): Element {
  return {} as Element;
}

async function loadModule() {
  vi.resetModules();
  FakeResizeObserver.instances = [];
  return import('../../src/renderer/utils/shared-resize-observer');
}

function onlyObserver(): FakeResizeObserver {
  expect(FakeResizeObserver.instances).toHaveLength(1);
  return FakeResizeObserver.instances[0];
}

describe('observeResize', () => {
  beforeEach(() => {
    reportRendererFailure.mockClear();
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('observes an element once however many callbacks it has, and runs each on an entry', async () => {
    const { observeResize } = await loadModule();
    const element = fakeElement();
    const first = vi.fn();
    const second = vi.fn();
    observeResize(element, first);
    observeResize(element, second);
    const observer = onlyObserver();
    expect(observer.observe).toHaveBeenCalledTimes(1);
    expect(observer.observe).toHaveBeenCalledWith(element);

    const entry = { target: element };
    observer.deliver([entry]);
    expect(first).toHaveBeenCalledWith(entry);
    expect(second).toHaveBeenCalledWith(entry);
  });

  it('unsubscribing one leaves the other firing; the last one unobserves, and a later entry runs neither', async () => {
    const { observeResize } = await loadModule();
    const element = fakeElement();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = observeResize(element, first);
    const stopSecond = observeResize(element, second);
    const observer = onlyObserver();

    stopFirst();
    expect(observer.unobserve).not.toHaveBeenCalled();
    observer.deliver([{ target: element }]);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    stopSecond();
    expect(observer.unobserve).toHaveBeenCalledTimes(1);
    expect(observer.unobserve).toHaveBeenCalledWith(element);
    observer.deliver([{ target: element }]);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a double unsubscribe is a no-op', async () => {
    const { observeResize } = await loadModule();
    const element = fakeElement();
    const stop = observeResize(element, vi.fn());
    const observer = onlyObserver();
    stop();
    stop();
    expect(observer.unobserve).toHaveBeenCalledTimes(1);
  });

  it('a stale unsubscribe does not unobserve an element that was subscribed again', async () => {
    const { observeResize } = await loadModule();
    const element = fakeElement();
    const survivor = vi.fn();
    const stopOld = observeResize(element, vi.fn());
    stopOld();
    observeResize(element, survivor);
    const observer = onlyObserver();
    stopOld();
    expect(observer.unobserve).toHaveBeenCalledTimes(1);
    observer.deliver([{ target: element }]);
    expect(survivor).toHaveBeenCalledTimes(1);
  });

  it('a throwing callback does not stop the next callback or the next element, and is reported', async () => {
    const { observeResize } = await loadModule();
    const elementA = fakeElement();
    const elementB = fakeElement();
    const failure = new Error('boom');
    const throwing = vi.fn(() => { throw failure; });
    const afterThrowing = vi.fn();
    const otherElement = vi.fn();
    observeResize(elementA, throwing);
    observeResize(elementA, afterThrowing);
    observeResize(elementB, otherElement);

    onlyObserver().deliver([{ target: elementA }, { target: elementB }]);

    expect(throwing).toHaveBeenCalledTimes(1);
    expect(afterThrowing).toHaveBeenCalledTimes(1);
    expect(otherElement).toHaveBeenCalledTimes(1);
    expect(reportRendererFailure).toHaveBeenCalledTimes(1);
    expect(reportRendererFailure).toHaveBeenCalledWith('resize-observer', 'callback', failure);
  });

  it('ignores an entry for an element nobody subscribed to', async () => {
    const { observeResize } = await loadModule();
    const subscribed = vi.fn();
    observeResize(fakeElement(), subscribed);
    onlyObserver().deliver([{ target: fakeElement() }]);
    expect(subscribed).not.toHaveBeenCalled();
    expect(reportRendererFailure).not.toHaveBeenCalled();
  });
});
