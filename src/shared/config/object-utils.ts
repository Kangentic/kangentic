/** Retrieve a value from a nested object using a dotted key path (e.g. "terminal.fontSize"). */
export function getNestedValue(object: object, keyPath: string): unknown {
  const parts = keyPath.split('.');
  let current: unknown = object;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Check whether a dotted key path exists in a nested object. */
export function hasNestedKey(object: object, keyPath: string): boolean {
  const parts = keyPath.split('.');
  let current: unknown = object;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return false;
    if (!(part in (current as Record<string, unknown>))) return false;
    current = (current as Record<string, unknown>)[part];
  }
  return true;
}

/** Remove a dotted key path from a nested object (mutates in place), then prune empty parents. */
export function removeNestedKey(object: object, keyPath: string): void {
  const parts = keyPath.split('.');
  const ancestors: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let current: unknown = object;
  for (let index = 0; index < parts.length - 1; index++) {
    if (current == null || typeof current !== 'object') return;
    ancestors.push({ parent: current as Record<string, unknown>, key: parts[index] });
    current = (current as Record<string, unknown>)[parts[index]];
  }
  if (current != null && typeof current === 'object') {
    delete (current as Record<string, unknown>)[parts[parts.length - 1]];
  }
  // Prune empty parent objects bottom-up
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const { parent, key } = ancestors[index];
    const child = parent[key];
    if (child != null && typeof child === 'object' && Object.keys(child as Record<string, unknown>).length === 0) {
      delete parent[key];
    } else {
      break;
    }
  }
}

/** Check if an object is a flat key-value map (all values are primitives, not nested objects/arrays). */
function isFlatMap(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(
    (item) => item === null || typeof item !== 'object',
  );
}

interface DeepMergeOptions {
  /** When true (default), flat maps (all-primitive-value objects) are replaced
   *  entirely instead of merged key-by-key. This allows key deletion in
   *  dictionary-style maps like `labelColors: Record<string, string>`.
   *  Set to false for config overlay operations where partial overrides
   *  should merge into the base without dropping unmentioned keys. */
  replaceFlatMaps?: boolean;
  /** Dotted paths whose object value should always be REPLACED wholesale rather
   *  than merged key-by-key. Use this for true dictionary fields (Record-like)
   *  where deletion via partial update must work, even when `replaceFlatMaps`
   *  is false (e.g. typed configs that contain a few dictionary children). */
  dictionaryPaths?: ReadonlyArray<string>;
}

/** Deep-merge source into target (returns new object). Allows null to override.
 *
 *  Default behavior: flat maps (objects with only primitive values) are replaced
 *  entirely, not merged key-by-key. This allows key deletion in dictionary-style
 *  maps like `labelColors: Record<string, string>`.
 *
 *  Two options modify the heuristic:
 *  - `replaceFlatMaps: false` -- forces key-by-key merge for ALL flat maps. Use
 *    this when partial updates to typed structs (e.g. `contextBar: { showShell, showVersion, ... }`)
 *    must preserve unmentioned keys.
 *  - `dictionaryPaths: string[]` -- forces wholesale REPLACE at specific dotted
 *    paths regardless of `replaceFlatMaps`. Use this with `replaceFlatMaps: false`
 *    to opt specific dictionary fields back into replace semantics (so deletion
 *    via partial update still works) while keeping merge semantics elsewhere. */
export function deepMerge<T extends object>(target: T, source: Partial<T>, options?: DeepMergeOptions): T {
  return deepMergeInternal(target, source, options, '');
}

function deepMergeInternal<T extends object>(target: T, source: Partial<T>, options: DeepMergeOptions | undefined, currentPath: string): T {
  const replaceFlatMaps = options?.replaceFlatMaps !== false;
  const dictionaryPaths = options?.dictionaryPaths;
  const result = { ...target } as Record<string, unknown>;
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const path = currentPath ? `${currentPath}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && typeof result[key] === 'object') {
      const isExplicitDictionary = dictionaryPaths?.includes(path) ?? false;
      if (isExplicitDictionary || (replaceFlatMaps && isFlatMap(value) && isFlatMap(result[key]))) {
        result[key] = { ...value as Record<string, unknown> };
      } else {
        result[key] = deepMergeInternal(result[key] as Record<string, unknown>, value as Record<string, unknown>, options, path);
      }
    } else {
      result[key] = value;
    }
  }
  return result as T;
}

/** Typed deep-merge for config overlay (global + project overrides).
 *  Disables flat-map replacement so partial overrides preserve unmentioned keys. */
export function deepMergeConfig<T extends object>(base: T, overrides: Partial<T> | Record<string, unknown>): T {
  // `workspaceByProject` holds wholesale per-project window-layout snapshots: REPLACE
  // the map (a changed tile tree must not deep-merge into the old one). Other keys
  // still merge so partial overrides preserve unmentioned settings. This is a
  // deliberately NARROWER set than config-manager's CONFIG_DICTIONARY_PATHS: that list
  // also wholesale-replaces labelColors/cliPaths/hotkeyOverrides on a partial SAVE so
  // deletion works, but on this overlay/read path those must still merge so a project
  // inherits global settings. Keep the two lists separate; do not unify them.
  // `boardPrompts` is one project's whole prompt library and is never stored globally,
  // so it is replaced too: a merge kept a key the new library dropped, and Settings'
  // Restore default left the built-in prompt customized.
  return deepMerge(base, overrides as Partial<T>, { replaceFlatMaps: false, dictionaryPaths: ['workspaceByProject', 'boardPrompts'] });
}

/** Simple deep equality check for plain values, arrays, and objects. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) =>
      deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    );
  }
  return false;
}
