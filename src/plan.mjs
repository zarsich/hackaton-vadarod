/**
 * Standalone, dependency-free plan validation.
 *
 * raw: array of {tool: string, args: plain JSON object}
 * registry: Map<string, { validate(args): boolean }>
 *
 * Fails closed: returns null on any problem, otherwise returns a copied list
 * of steps ({tool, args}) so callers never share references with `raw`.
 *
 * @param {unknown} raw
 * @param {Map<string, { validate: (args: object) => boolean }>} registry
 * @param {number} [maxSteps=4]
 * @returns {Array<{ tool: string, args: object }> | null}
 */
export function validatePlan(raw, registry, maxSteps = 4) {
  // --- registry sanity ---
  if (!(registry instanceof Map)) return null;

  // --- step count ---
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return null;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) return null;
  if (raw.length > maxSteps) return null;

  const seen = new Set();
  const result = [];

  for (let i = 0; i < raw.length; i++) {
    const step = raw[i];

    // step must be a plain object
    if (!isPlainObject(step)) return null;

    // only `tool` and `args` keys allowed
    const keys = Object.keys(step);
    for (const key of keys) {
      if (key !== 'tool' && key !== 'args') return null;
    }
    if (!Object.prototype.hasOwnProperty.call(step, 'tool')) return null;
    if (!Object.prototype.hasOwnProperty.call(step, 'args')) return null;
    // symbols are not representable JSON; reject anything non-enumerable exotic
    if (Object.getOwnPropertySymbols(step).length > 0) return null;

    const { tool, args } = step;

    // tool must be a non-empty string present in the registry
    if (typeof tool !== 'string' || tool.length === 0) return null;
    if (!registry.has(tool)) return null;

    // duplicate tool names are rejected regardless of args
    if (seen.has(tool)) return null;
    seen.add(tool);

    // args must be defined and a plain JSON object
    if (args === undefined || args === null) return null;
    if (!isPlainObject(args)) return null;
    if (Object.getOwnPropertySymbols(args).length > 0) return null;
    if (!isJsonSafe(args)) return null;

    // descriptor + validator must exist and pass
    const descriptor = registry.get(tool);
    if (descriptor === null || typeof descriptor !== 'object') return null;
    if (typeof descriptor.validate !== 'function') return null;

    let ok;
    try {
      ok = descriptor.validate(args);
    } catch {
      return null;
    }
    if (ok !== true) return null;

    // copy args so callers cannot mutate registry-visible state
    const argsCopy = structuredCloneSafe(args);
    if (argsCopy === null) return null;

    result.push({ tool, args: argsCopy });
  }

  return result;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Accepts only JSON-representable values: plain objects, arrays, strings,
 * finite numbers, booleans and null. Rejects functions, undefined, symbols,
 * bigint, class instances, cycles.
 */
function isJsonSafe(value, seenSet) {
  const seen = seenSet || new Set();

  if (value === null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(value);
  if (t !== 'object') return false;

  if (seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) return false;
      if (!isJsonSafe(value[i], seen)) return false;
    }
    seen.delete(value);
    return true;
  }

  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!isJsonSafe(value[key], seen)) return false;
  }
  seen.delete(value);
  return true;
}

function structuredCloneSafe(value) {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string') return null;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export default validatePlan;
