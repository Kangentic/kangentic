import type { OpenCodeModelInventory } from './capability-discovery';

/**
 * The model list an OpenCode-shaped CLI printed, kept per CLI path, with the
 * rules every reader of it shares. The OpenCode and Kilo adapters each hold
 * one, and each hands it its own read (`opencode models`, `kilo models`).
 *
 * - The list is kept until a forced read (a model dropdown opening) or a
 *   re-detection (`markStale`), since each read starts the CLI's provider layer.
 * - A read that fails keeps the last list read from this CLI, even a stale one,
 *   rather than emptying the picker.
 * - Concurrent asks for the same path share the read in flight.
 * - A read a re-detection overtook is not kept: the CLI at the path may be
 *   another one now.
 * - An unforced ask answers with the list it has and starts the read, and the
 *   listener (`onChanged`) is told once that read lands with a different list.
 *   The agent list waits on every agent's discovery, so an unforced ask never
 *   holds every agent's row for one CLI's provider start.
 */
export class OpenCodeModelInventoryCache {
  /** The last read, per CLI path. Null inventory: the read failed. Stale: a re-detection since. */
  private entry: { cliPath: string; inventory: OpenCodeModelInventory | null; stale: boolean } | null = null;

  /** The read in flight, per CLI path. */
  private pending: { cliPath: string; read: Promise<OpenCodeModelInventory | null> } | null = null;

  private listener: (() => void) | null = null;

  /**
   * The list a discovery answers with: the kept one for `cliPath`, after a fresh
   * read when `forceRefresh`. `readModels` runs only when the kept list is
   * missing, stale, or a forced read was asked for.
   */
  async inventoryFor(
    cliPath: string,
    forceRefresh: boolean,
    readModels: () => Promise<OpenCodeModelInventory | null>,
  ): Promise<OpenCodeModelInventory | null> {
    const entry = this.entry?.cliPath === cliPath ? this.entry : undefined;
    let inventory = entry?.inventory ?? null;
    if (forceRefresh || !entry || entry.stale) {
      const read = this.read(cliPath, readModels, entry?.inventory ?? null);
      if (forceRefresh) {
        inventory = await read;
      } else {
        // This answer went out without the read, so an inventory built from it
        // lacks the models. Say so once the read lands, unless it found what
        // this answer already had.
        const answered = JSON.stringify(inventory);
        void read.then((landed) => {
          if (JSON.stringify(landed) !== answered) this.listener?.();
        });
      }
    }
    return inventory;
  }

  /** The kept list for `cliPath`, or null when none has been read from it. */
  inventoryOf(cliPath: string): OpenCodeModelInventory | null {
    return this.entry?.cliPath === cliPath ? this.entry.inventory : null;
  }

  /** The CLI's own name for a model id, from the last list read. */
  displayName(modelId: string): string | null {
    return this.entry?.inventory?.displayNames[modelId] ?? null;
  }

  /** A re-detection: the next ask reads again, and the read in flight is not kept. */
  markStale(): void {
    if (this.entry) this.entry = { ...this.entry, stale: true };
    this.pending = null;
  }

  /** Told when a read an unforced ask did not wait for lands with a different list. */
  onChanged(listener: () => void): void {
    this.listener = listener;
  }

  private read(
    cliPath: string,
    readModels: () => Promise<OpenCodeModelInventory | null>,
    fallback: OpenCodeModelInventory | null,
  ): Promise<OpenCodeModelInventory | null> {
    if (this.pending?.cliPath === cliPath) return this.pending.read;
    const read: Promise<OpenCodeModelInventory | null> = readModels().then((fresh) => {
      const inventory = fresh ?? fallback;
      if (this.pending?.read === read) this.entry = { cliPath, inventory, stale: false };
      return inventory;
    }).finally(() => {
      if (this.pending?.read === read) this.pending = null;
    });
    this.pending = { cliPath, read };
    return read;
  }
}
