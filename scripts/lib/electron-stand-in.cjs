/**
 * `electron` for a script that bundles main-process code and runs it under plain Node
 * (`importTsModule`'s `alias`). The code under test imports it and never calls it, so every name
 * answers with a function that can be called, constructed or read further, and does nothing.
 */
function nothing() {}
const standIn = new Proxy(nothing, {
  get: (_target, name) => {
    if (name === Symbol.toPrimitive) return () => '';
    // Never a promise: awaiting the stand-in would hang.
    if (name === 'then') return undefined;
    return standIn;
  },
  // esbuild reads a CommonJS module through an object made on its prototype.
  getPrototypeOf: () => standIn,
  apply: () => standIn,
  construct: () => standIn,
});

module.exports = standIn;
