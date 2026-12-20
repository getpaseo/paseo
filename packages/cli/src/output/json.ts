/**
 * JSON renderer for CLI output.
 *
 * Renders structured data as formatted JSON for machine consumption.
 */

import type { AnyCommandResult, OutputOptions } from "./types.js";

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function isJsonNullLike(value: unknown, inArray: boolean): boolean {
  if (value === null) return true;
  if (typeof value === "number") return !Number.isFinite(value);
  return inArray && isJsonOmitted(value);
}

function hasToJson(value: object): boolean {
  return typeof (value as { toJSON?: unknown }).toJSON === "function";
}

function jsonArraysEqual(arrA: unknown[], arrB: unknown[]): boolean {
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (!jsonEqual(arrA[i], arrB[i], true)) return false;
  }
  return true;
}

function jsonObjectsEqual(objA: Record<string, unknown>, objB: Record<string, unknown>): boolean {
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  let i = 0;
  let j = 0;
  while (true) {
    while (i < keysA.length && isJsonOmitted(objA[keysA[i]!])) i += 1;
    while (j < keysB.length && isJsonOmitted(objB[keysB[j]!])) j += 1;
    if (i === keysA.length || j === keysB.length) {
      return i === keysA.length && j === keysB.length;
    }
    const keyA = keysA[i]!;
    const keyB = keysB[j]!;
    if (keyA !== keyB || !jsonEqual(objA[keyA], objB[keyB], false)) {
      return false;
    }
    i += 1;
    j += 1;
  }
}

function jsonEqual(a: unknown, b: unknown, inArray: boolean): boolean {
  if (a === b) return true;
  if (isJsonNullLike(a, inArray) && isJsonNullLike(b, inArray)) return true;
  if (isJsonOmitted(a) && isJsonOmitted(b)) return true;
  const aIsObj = typeof a === "object" && a !== null;
  const bIsObj = typeof b === "object" && b !== null;
  if ((aIsObj && hasToJson(a)) || (bIsObj && hasToJson(b))) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  if (!aIsObj || !bIsObj) return false;
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  return aIsArr
    ? jsonArraysEqual(a, b as unknown[])
    : jsonObjectsEqual(a as Record<string, unknown>, b as Record<string, unknown>);
}

export function allSerializedEqual(serialized: unknown[]): boolean {
  if (serialized.length <= 1) {
    return true;
  }
  const first = serialized[0];
  for (let i = 1; i < serialized.length; i += 1) {
    if (!jsonEqual(serialized[i], first, false)) {
      return false;
    }
  }
  return true;
}

/** Render command result as JSON */
export function renderJson<T>(result: AnyCommandResult<T>, _options: OutputOptions): string {
  const { schema } = result;

  // Apply custom serializer if provided
  if (schema.serialize) {
    if (result.type === "list") {
      // If all items serialize to the same object, return just one
      // This handles the case where a list of key-value rows should serialize
      // to a single structured object
      const serialized = result.data.map((item) => schema.serialize!(item));
      if (serialized.length > 0 && allSerializedEqual(serialized)) {
        return JSON.stringify(serialized[0], null, 2);
      }
      return JSON.stringify(serialized, null, 2);
    } else {
      const serialized = schema.serialize(result.data);
      return JSON.stringify(serialized, null, 2);
    }
  }

  return JSON.stringify(result.data, null, 2);
}

/** Render a single item as JSON line (for NDJSON streaming) */
export function renderJsonLine<T>(item: T, serialize?: (data: T) => unknown): string {
  const output = serialize ? serialize(item) : item;
  return JSON.stringify(output);
}
