/**
 * Validates a phrasing payload against an allowlisted style set and an
 * expected list of opaque IDs.
 *
 * Accepts only a JSON object (plain object with own keys exclusively
 * {style, order}) where:
 *   - style is one of the ids in `allowedStyles` (Set)
 *   - order is an Array that is an exact permutation of `allowedIds`
 *     (same length, no duplicates, no missing IDs, no foreign IDs)
 *
 * Returns a shallow copy `{ style, order }` on success, or `null` when the
 * value is unacceptable. Free-form text is never accepted.
 *
 * @param {unknown} value Candidate payload.
 * @param {Iterable<string>} allowedIds Expected opaque IDs.
 * @param {Iterable<string>} allowedStyles Allowed style identifiers.
 * @returns {{style: string, order: string[]} | null}
 */
export function validatePhrasing(value, allowedIds, allowedStyles) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }

  const keys = Object.keys(value);
  if (keys.length !== 2) {
    return null;
  }
  for (const key of keys) {
    if (key !== "style" && key !== "order") {
      return null;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(value, "style")) {
    return null;
  }
  if (!Object.prototype.hasOwnProperty.call(value, "order")) {
    return null;
  }

  const { style, order } = value;

  // Style must be a non-empty string explicitly allowlisted.
  if (typeof style !== "string" || style.length === 0) {
    return null;
  }
  if (!(allowedStyles instanceof Set)) {
    return null;
  }
  if (!allowedStyles.has(style)) {
    return null;
  }

  if (!Array.isArray(order)) {
    return null;
  }
  if (!Array.isArray(allowedIds)) {
    return null;
  }
  if (order.length !== allowedIds.length) {
    return null;
  }

  const expected = new Set();
  for (const id of allowedIds) {
    if (typeof id !== "string" || id.length === 0) {
      return null;
    }
    if (expected.has(id)) {
      // Ambiguous allowlist: cannot define an exact permutation.
      return null;
    }
    expected.add(id);
  }
  if (expected.size === 0) {
    return null;
  }

  const seen = new Set();
  for (const id of order) {
    if (typeof id !== "string" || id.length === 0) {
      return null;
    }
    if (!expected.has(id)) {
      return null;
    }
    if (seen.has(id)) {
      return null;
    }
    seen.add(id);
  }
  if (seen.size !== expected.size) {
    return null;
  }

  return { style, order: order.slice() };
}

export default validatePhrasing;
