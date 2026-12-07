/**
 * Wait for `work` or `timeoutMs`, whichever ends first. The timer is unref'd,
 * so the bound alone never holds the process open, and cleared once `work`
 * settles first. `work` must not reject: a caller that waits on reads which
 * can fail catches them before handing them here.
 */
export async function boundedWait(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}
