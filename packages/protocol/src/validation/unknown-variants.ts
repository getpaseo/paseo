import type { z } from "zod";

// A newer peer can send a tag or enum value this reader has never seen. Inside a list, that element
// is skipped and the rest of the message is kept. Outside a list, the read fails with
// `unknownVariant: true`, so the caller can drop that one message instead of treating it as
// corrupt. Known variants with missing or mistyped fields still fail.
//
// Schemas stay closed, so their types stay exhaustive, and the generated validators need no
// catch-all branch. This works on issues, so generated validators and Zod behave the same.

export type WirePath = readonly PropertyKey[];

export type WireValidationResult<T> =
  | { success: true; data: T }
  | { success: false; error: z.ZodError };

export interface WireValidator<T> {
  safeParse(input: unknown): WireValidationResult<T>;
}

export type WireReadResult<T> =
  | { success: true; data: T; skipped: WirePath[] }
  | { success: false; error: z.ZodError; unknownVariant: boolean };

interface UnitEntry {
  element: WirePath;
  unknownVariant: boolean;
}

interface PathTrieNode {
  children?: Map<PropertyKey, PathTrieNode>;
  unit?: UnitEntry;
}

function getOrCreateTrieNode(
  root: PathTrieNode,
  path: readonly PropertyKey[],
  elementLength: number,
): PathTrieNode {
  let node = root;
  for (let depth = 0; depth < elementLength; depth += 1) {
    const segment = path[depth]!;
    let children = node.children;
    if (children === undefined) {
      children = new Map();
      node.children = children;
    }
    let next = children.get(segment);
    if (next === undefined) {
      next = {};
      children.set(segment, next);
    }
    node = next;
  }
  return node;
}

export function safeParseSkippingUnknownVariants<T>(
  validator: WireValidator<T>,
  input: unknown,
): WireReadResult<T> {
  const first = validator.safeParse(input);
  if (first.success) return { success: true, data: first.data, skipped: [] };

  // Each issue belongs to its innermost list element, or to the whole value. A unit is an unknown
  // variant when any of its issues is: a single-tag object reports its missing fields alongside
  // the tag it did not recognize.
  const issues = first.error.issues;
  const root: PathTrieNode = {};
  const units: UnitEntry[] = [];
  let hasRootIssue = false;
  let rootUnknownVariant = false;

  for (let i = 0; i < issues.length; i += 1) {
    const issue = issues[i]!;
    const path = issue.path;
    const { elementLength, value } = locate(input, path);
    if (elementLength === 0) {
      hasRootIssue = true;
      // A missing tag or enum value is a malformed message, not a newer variant.
      if (!rootUnknownVariant && value !== undefined && isUnknownVariant(issue)) {
        rootUnknownVariant = true;
      }
      continue;
    }

    const node = getOrCreateTrieNode(root, path, elementLength);
    const unit = node.unit;
    if (unit === undefined) {
      const created: UnitEntry = {
        element: path.slice(0, elementLength),
        unknownVariant: value !== undefined && isUnknownVariant(issue),
      };
      node.unit = created;
      units.push(created);
    } else if (!unit.unknownVariant && value !== undefined && isUnknownVariant(issue)) {
      unit.unknownVariant = true;
    }
  }

  let unknownVariant = !hasRootIssue || rootUnknownVariant;
  if (unknownVariant) {
    for (let i = 0; i < units.length; i += 1) {
      if (!units[i]!.unknownVariant) {
        unknownVariant = false;
        break;
      }
    }
  }

  const fail = { success: false as const, error: first.error, unknownVariant };
  if (!unknownVariant || hasRootIssue) return fail;

  const skipped: WirePath[] = [];
  const pruned = root.children !== undefined ? pruneAndCollect(input, root, skipped) : input;
  const retry = validator.safeParse(pruned);
  return retry.success ? { success: true, data: retry.data, skipped } : fail;
}

function isUnknownVariant(issue: z.core.$ZodIssue): boolean {
  if (issue.code === "invalid_value") return true;
  if (issue.code !== "invalid_union" || issue.inclusive === false) return false;
  // A discriminated union reports an unrecognized tag with no branch errors.
  if (issue.errors.length === 0) return issue.discriminator !== undefined;
  // A plain union fails on an unknown tag in every branch.
  return issue.errors.every((branch) => branch.some(isUnknownVariant));
}

// The value at `path`, and the prefix length of the innermost array element that contains it (0 if none).
function locate(
  input: unknown,
  path: readonly PropertyKey[],
): { elementLength: number; value: unknown } {
  let lastArrayDepth = -1;
  let value = input;
  for (let depth = 0; depth < path.length; depth += 1) {
    const segment = path[depth];
    if (Array.isArray(value) && typeof segment === "number") {
      lastArrayDepth = depth;
    }
    if (value === null || typeof value !== "object") {
      return { elementLength: lastArrayDepth + 1, value: undefined };
    }
    value = (value as Record<PropertyKey, unknown>)[segment as PropertyKey];
  }
  return { elementLength: lastArrayDepth + 1, value };
}

function compareSegment(left: PropertyKey, right: PropertyKey): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left) < String(right) ? -1 : 1;
}

// Prunes all outermost skipped array elements in a single O(N + K) copy pass per affected
// container while collecting skipped paths in exact document order.
function pruneAndCollect(value: unknown, node: PathTrieNode, skipped: WirePath[]): unknown {
  const children = node.children!;
  const size = children.size;

  if (size === 1) {
    const entry = children.entries().next().value!;
    const key = entry[0];
    const child = entry[1];
    if (!Array.isArray(value)) {
      const record = value as Record<PropertyKey, unknown>;
      return {
        ...record,
        [key]: pruneAndCollect(record[key], child, skipped),
      };
    }
    const idx = key as number;
    if (child.unit !== undefined) {
      skipped.push(child.unit.element);
      const out: unknown[] = [];
      for (let i = 0; i < idx; i += 1) out.push(value[i]);
      for (let i = idx + 1; i < value.length; i += 1) out.push(value[i]);
      return out;
    }
    const copy = value.slice();
    copy[idx] = pruneAndCollect(value[idx], child, skipped);
    return copy;
  }

  const keys: PropertyKey[] = [];
  let sorted = true;
  let prevKey: PropertyKey | undefined;
  for (const key of children.keys()) {
    if (keys.length > 0 && compareSegment(prevKey!, key) > 0) {
      sorted = false;
    }
    keys.push(key);
    prevKey = key;
  }
  if (!sorted) {
    keys.sort(compareSegment);
  }

  if (!Array.isArray(value)) {
    const copy: Record<PropertyKey, unknown> = { ...(value as Record<PropertyKey, unknown>) };
    for (let j = 0; j < size; j += 1) {
      const key = keys[j]!;
      copy[key] = pruneAndCollect(copy[key], children.get(key)!, skipped);
    }
    return copy;
  }

  let hasRemoval = false;
  for (let j = 0; j < size; j += 1) {
    if (children.get(keys[j]!)!.unit !== undefined) {
      hasRemoval = true;
      break;
    }
  }

  if (!hasRemoval) {
    const copy = value.slice();
    for (let j = 0; j < size; j += 1) {
      const idx = keys[j] as number;
      copy[idx] = pruneAndCollect(value[idx], children.get(idx)!, skipped);
    }
    return copy;
  }

  const out: unknown[] = [];
  let cursor = 0;
  for (let j = 0; j < size; j += 1) {
    const idx = keys[j] as number;
    const child = children.get(idx)!;
    while (cursor < idx) {
      out.push(value[cursor++]);
    }
    if (child.unit !== undefined) {
      skipped.push(child.unit.element);
    } else {
      out.push(pruneAndCollect(value[idx], child, skipped));
    }
    cursor = idx + 1;
  }
  while (cursor < value.length) {
    out.push(value[cursor++]);
  }
  return out;
}
