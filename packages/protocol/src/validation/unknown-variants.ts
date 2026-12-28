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

export function safeParseSkippingUnknownVariants<T>(
  validator: WireValidator<T>,
  input: unknown,
): WireReadResult<T> {
  const first = validator.safeParse(input);
  if (first.success) return { success: true, data: first.data, skipped: [] };

  // Each issue belongs to its innermost list element, or to the whole value. A unit is an unknown
  // variant when any of its issues is: a single-tag object reports its missing fields alongside
  // the tag it did not recognize.
  const units = new Map<string, { element: WirePath | null; unknownVariant: boolean }>();
  for (const issue of first.error.issues) {
    const { element, value } = locate(input, issue.path);
    const key = element ? JSON.stringify(element.map(String)) : "";
    const unit = units.get(key) ?? { element, unknownVariant: false };
    // A missing tag or enum value is a malformed message, not a newer variant.
    unit.unknownVariant ||= value !== undefined && isUnknownVariant(issue);
    units.set(key, unit);
  }

  const unitList = [...units.values()];
  const unknownVariant = unitList.every((unit) => unit.unknownVariant);
  const fail = { success: false as const, error: first.error, unknownVariant };
  if (!unknownVariant) return fail;
  const elements: WirePath[] = [];
  for (const unit of unitList) {
    if (!unit.element) return fail;
    elements.push(unit.element);
  }

  const skipped = outermost(elements);
  // Last-first, so removing one element never shifts the path of another.
  let pruned = input;
  for (let index = skipped.length - 1; index >= 0; index -= 1) {
    pruned = removeAt(pruned, skipped[index], 0);
  }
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

// The value at `path`, and the path of the innermost array element that contains it, if any.
function locate(
  input: unknown,
  path: readonly PropertyKey[],
): { element: WirePath | null; value: unknown } {
  let element: WirePath | null = null;
  let value = input;
  for (let depth = 0; depth < path.length; depth += 1) {
    const segment = path[depth];
    if (Array.isArray(value) && typeof segment === "number") {
      element = path.slice(0, depth + 1);
    }
    if (value === null || typeof value !== "object") return { element, value: undefined };
    value = (value as Record<PropertyKey, unknown>)[segment as PropertyKey];
  }
  return { element, value };
}

function isPrefix(prefix: WirePath, path: WirePath): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => segment === path[index]);
}

function comparePaths(a: WirePath, b: WirePath): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (typeof left === "number" && typeof right === "number") return left - right;
    return String(left) < String(right) ? -1 : 1;
  }
  return a.length - b.length;
}

// Unique element paths, dropping any inside another skipped element, in document order.
function outermost(elements: WirePath[]): WirePath[] {
  const sorted = [...elements].sort(comparePaths);
  const kept: WirePath[] = [];
  for (const element of sorted) {
    const previous = kept[kept.length - 1];
    if (!previous || !isPrefix(previous, element)) kept.push(element);
  }
  return kept;
}

// Removes one array element, copying only the containers along its path.
function removeAt(value: unknown, path: WirePath, depth: number): unknown {
  const segment = path[depth];
  if (Array.isArray(value)) {
    const position = segment as number;
    if (depth === path.length - 1) {
      return [...value.slice(0, position), ...value.slice(position + 1)];
    }
    const copy = [...value];
    copy[position] = removeAt(value[position], path, depth + 1);
    return copy;
  }
  const record = value as Record<PropertyKey, unknown>;
  return {
    ...record,
    [segment as PropertyKey]: removeAt(record[segment as PropertyKey], path, depth + 1),
  };
}
