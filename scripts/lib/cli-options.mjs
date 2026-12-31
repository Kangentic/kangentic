/** Command line flags for the manual scripts that make paid agent calls. */

/** What each kind of flag takes, and how its value is read. */
const KINDS = {
  text: { needs: 'a value', read: (value) => value },
  count: { needs: 'a whole number of at least 1', read: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? Number(value) : null) },
  amount: { needs: 'a number above 0', read: (value) => (/^\d+(\.\d+)?$/.test(value) && Number(value) > 0 ? Number(value) : null) },
};

/**
 * `--flag value` pairs and bare `--flag` switches, by name. With `kinds`, a map from each flag to
 * 'text', 'count', 'amount' or 'switch', a flag it does not name and a value of another kind throw.
 * A script with a spending limit passes it: a limit read as NaN is no limit.
 */
export function parseOptions(argv, kinds = null) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag.startsWith('--')) throw new Error(`Unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (kinds && !Object.hasOwn(kinds, name)) throw new Error(`Unknown flag ${flag}. Use ${Object.keys(kinds).map((known) => `--${known}`).join(', ')}, each with its value after a space.`);
    const next = argv[index + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    if (kinds?.[name] === 'switch' || (!kinds && !hasValue)) {
      options[name] = true;
      continue;
    }
    const kind = KINDS[kinds?.[name] ?? 'text'];
    const value = hasValue ? kind.read(next) : null;
    if (value === null) throw new Error(`${flag} needs ${kind.needs}${hasValue ? `, not ${next}` : ''}.`);
    options[name] = value;
    index += 1;
  }
  return options;
}

/** A comma-separated flag's items, or null when it was not given. */
export function listOption(value) {
  return typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : null;
}
