import { describe, expect, it } from 'vitest';
import { PublishButtonsShown } from '../../src/main/artifacts/local/publish-buttons-shown';
import { publishButtonKey } from '../../src/shared/artifacts/local-artifacts';

// A Publish button can be on screen in a popped-out Artifacts window while only the main
// window toasts, so main keeps each window's buttons and answers which windows show one.
describe('PublishButtonsShown', () => {
  const key = publishButtonKey('project-1', 'task-1', 'art000000001', 2);

  it('finds the button in whichever window reported it, not only the main one', () => {
    const shown = new PublishButtonsShown();
    shown.sync(1, []);
    shown.sync(7, [key]);
    expect(shown.windowsShowing(key)).toEqual([7]);
    expect(shown.windowsShowing(publishButtonKey('project-1', 'task-1', 'art000000001', 3))).toEqual([]);
  });

  it('replaces a window\'s whole set on each report, so a button that unmounted is gone', () => {
    const shown = new PublishButtonsShown();
    shown.sync(7, [key]);
    shown.sync(7, [publishButtonKey('project-1', 'task-1', 'art000000001', 3)]);
    expect(shown.windowsShowing(key)).toEqual([]);
  });

  it('forgets a window that reports nothing, as a closed window does', () => {
    const shown = new PublishButtonsShown();
    shown.sync(7, [key]);
    shown.sync(9, [key]);
    shown.sync(7, []);
    expect(shown.windowsShowing(key)).toEqual([9]);
  });
});
