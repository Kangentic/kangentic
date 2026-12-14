/**
 * Which Publish buttons each window shows (#1370 [85]), as `projectId:taskId:artifactId:version`
 * keys. A Publish that lands while its button is on screen raises no toast, because the button
 * turns to Published where the person is looking. The button can be in a popped-out Artifacts
 * window or the detached Agent Monitor while only the main window toasts, so main keeps every
 * window's set. A window reports its whole set each time, so a lost report is repaired by the
 * next, and a window that goes takes its set with it.
 */
export class PublishButtonsShown {
  private readonly byWindow = new Map<number, ReadonlySet<string>>();

  /** Replace what one window shows. */
  sync(windowId: number, keys: readonly string[]): void {
    if (keys.length === 0) this.byWindow.delete(windowId);
    else this.byWindow.set(windowId, new Set(keys));
  }

  /** The windows that show this key. */
  windowsShowing(key: string): number[] {
    const windows: number[] = [];
    for (const [windowId, keys] of this.byWindow) {
      if (keys.has(key)) windows.push(windowId);
    }
    return windows;
  }
}

/** Every window's Publish buttons. The IPC handler writes it, and the publisher reads it at an end. */
export const publishButtonsShown = new PublishButtonsShown();
