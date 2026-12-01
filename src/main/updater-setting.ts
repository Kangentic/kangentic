/**
 * The one place `applyRuntimeConfig` reaches when the Automatic updates switch
 * changes (task #1264). The updater registers its listener at init; this module
 * imports nothing from Electron, so the config path and its unit tests stay
 * free of `electron-updater`, as `platform/stay-awake-main.ts` does for Stay awake.
 */

let listener: ((enabled: boolean) => void) | null = null;

/** Register the updater's listener, or clear it with null (the unit tests do). */
export function setAutoUpdateSettingListener(next: ((enabled: boolean) => void) | null): void {
  listener = next;
}

/** Push the Automatic updates switch to the updater. A no-op before it registers. */
export function applyAutoUpdateSetting(enabled: boolean): void {
  listener?.(enabled);
}
