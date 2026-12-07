// Keeps data model values compatible with the components bound to them.
//
// The A2UI schema validates components, but not the data their {"path"} bindings point at. LLMs often
// write a single selection as a string, e.g. {"destination": "orlando"}, while a ChoicePicker's value
// must be a string array even when only one option can be chosen. The client then reports
// RUNTIME_ERROR "Type mismatch for key 'value'". These helpers wrap such scalars into a one-item array
// before the data reaches the client.

/** Component properties whose bound data must be a string array. */
const STRING_LIST_BINDINGS = { ChoicePicker: ['value'] };

const decode = (token) => token.replace(/~1/g, '/').replace(/~0/g, '~');
const split = (pointer) => (pointer === '/' || pointer === '' ? [] : pointer.replace(/^\//, '').split('/').map(decode));

/** Absolute data paths that must hold a string array, from a surface's components. */
export function stringListPaths(components /* Iterable<component> */) {
  const paths = new Set();
  for (const c of components) {
    for (const prop of STRING_LIST_BINDINGS[c?.component] ?? []) {
      const path = c[prop]?.path;
      // Relative paths live inside List templates and resolve per item; leave those alone.
      if (typeof path === 'string' && path.startsWith('/')) paths.add(path);
    }
  }
  return paths;
}

const isScalar = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const toList = (v) => [String(v)];

/**
 * Returns `value` (written at `pointer`) with every scalar at a string-list path wrapped in an array.
 *
 * @returns {{ value: unknown, fixed: string[] }} the possibly copied value, and the paths that were fixed
 */
export function coerceDataModelValue(pointer, value, listPaths) {
  const base = split(pointer || '/');
  const fixed = [];
  let result = value;
  for (const path of listPaths) {
    const target = split(path);
    if (target.length < base.length || base.some((t, i) => t !== target[i])) continue; // not under this write
    const rel = target.slice(base.length);
    if (rel.length === 0) {
      if (isScalar(result)) { result = toList(result); fixed.push(path); }
      continue;
    }
    // Walk to the parent; copy-on-write so the caller's object is not mutated.
    let parent = result;
    for (const key of rel.slice(0, -1)) parent = parent?.[key];
    const last = rel[rel.length - 1];
    if (parent && typeof parent === 'object' && isScalar(parent[last])) {
      if (result === value) result = structuredClone(value);
      let p = result;
      for (const key of rel.slice(0, -1)) p = p[key];
      p[last] = toList(p[last]);
      fixed.push(path);
    }
  }
  return { value: result, fixed };
}

/** Reads the value at a JSON pointer, or undefined. */
export function readPointer(model, pointer) {
  let v = model;
  for (const key of split(pointer)) v = v?.[key];
  return v;
}
