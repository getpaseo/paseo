import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  safeParseSkippingUnknownVariants,
  type WirePath,
  type WireReadResult,
  type WireValidator,
} from "./unknown-variants.js";

// Exact pre-optimization reference implementation used to assert 100% behavioral equivalence.
function baselineSafeParseSkippingUnknownVariants<T>(
  validator: WireValidator<T>,
  input: unknown,
): WireReadResult<T> {
  const first = validator.safeParse(input);
  if (first.success) return { success: true, data: first.data, skipped: [] };

  const units = new Map<string, { element: WirePath | null; unknownVariant: boolean }>();
  for (const issue of first.error.issues) {
    const { element, value } = baselineLocate(input, issue.path);
    const key = element ? JSON.stringify(element.map(String)) : "";
    const unit = units.get(key) ?? { element, unknownVariant: false };
    unit.unknownVariant ||= value !== undefined && baselineIsUnknownVariant(issue);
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

  const skipped = baselineOutermost(elements);
  let pruned = input;
  for (let index = skipped.length - 1; index >= 0; index -= 1) {
    pruned = baselineRemoveAt(pruned, skipped[index]!, 0);
  }
  const retry = validator.safeParse(pruned);
  return retry.success ? { success: true, data: retry.data, skipped } : fail;
}

function baselineIsUnknownVariant(issue: z.core.$ZodIssue): boolean {
  if (issue.code === "invalid_value") return true;
  if (issue.code !== "invalid_union" || issue.inclusive === false) return false;
  if (issue.errors.length === 0) return issue.discriminator !== undefined;
  return issue.errors.every((branch) => branch.some(baselineIsUnknownVariant));
}

function baselineLocate(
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

function baselineComparePaths(a: WirePath, b: WirePath): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (typeof left === "number" && typeof right === "number") return left - right;
    return String(left) < String(right) ? -1 : 1;
  }
  return a.length - b.length;
}

function baselineOutermost(elements: WirePath[]): WirePath[] {
  const sorted = [...elements].sort(baselineComparePaths);
  const kept: WirePath[] = [];
  for (const element of sorted) {
    const previous = kept[kept.length - 1];
    const isPrefix =
      previous !== undefined &&
      previous.length <= element.length &&
      previous.every((segment, index) => segment === element[index]);
    if (!previous || !isPrefix) kept.push(element);
  }
  return kept;
}

function baselineRemoveAt(value: unknown, path: WirePath, depth: number): unknown {
  const segment = path[depth];
  if (Array.isArray(value)) {
    const position = segment as number;
    if (depth === path.length - 1) {
      return [...value.slice(0, position), ...value.slice(position + 1)];
    }
    const copy = [...value];
    copy[position] = baselineRemoveAt(value[position], path, depth + 1);
    return copy;
  }
  const record = value as Record<PropertyKey, unknown>;
  return {
    ...record,
    [segment as PropertyKey]: baselineRemoveAt(record[segment as PropertyKey], path, depth + 1),
  };
}

const TagEnumSchema = z.enum(["alpha", "beta"]);

const LeafItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("count"), value: z.number() }),
]);

const GroupSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("bucket"),
    id: z.string(),
    items: z.array(LeafItemSchema),
    tags: z.array(TagEnumSchema),
  }),
  z.object({
    kind: z.literal("matrix"),
    rows: z.array(z.array(LeafItemSchema)),
  }),
]);

const EnvelopeSchema = z.object({
  version: z.number(),
  groups: z.array(GroupSchema),
  secondary: z.array(LeafItemSchema),
});

function expectMatchesBaseline<T>(validator: WireValidator<T>, input: unknown) {
  const snapshot = structuredClone(input);
  const expected = baselineSafeParseSkippingUnknownVariants(validator, input);
  const actual = safeParseSkippingUnknownVariants(validator, input);
  expect(actual).toEqual(expected);
  expect(input).toEqual(snapshot);
  return actual;
}

describe("safeParseSkippingUnknownVariants", () => {
  it("returns empty skipped list for valid and empty inputs without mutating", () => {
    const emptyInput = { version: 1, groups: [], secondary: [] };
    const emptyResult = expectMatchesBaseline(EnvelopeSchema, emptyInput);
    expect(emptyResult).toEqual({ success: true, data: emptyInput, skipped: [] });

    const validInput = {
      version: 1,
      groups: [
        {
          kind: "bucket",
          id: "g1",
          items: [{ type: "text", text: "ok" }],
          tags: ["alpha"],
        },
      ],
      secondary: [{ type: "count", value: 42 }],
    };
    const validResult = expectMatchesBaseline(EnvelopeSchema, validInput);
    expect(validResult).toEqual({ success: true, data: validInput, skipped: [] });
  });

  it("skips multiple indices in a single array including first, adjacent, last, and all", () => {
    const schema = z.object({ items: z.array(LeafItemSchema) });

    const mixed = {
      items: [
        { type: "future_0" },
        { type: "text", text: "keep-1" },
        { type: "future_2" },
        { type: "future_3" },
        { type: "count", value: 4 },
        { type: "future_5" },
      ],
    };
    const mixedResult = expectMatchesBaseline(schema, mixed);
    expect(mixedResult).toEqual({
      success: true,
      data: {
        items: [
          { type: "text", text: "keep-1" },
          { type: "count", value: 4 },
        ],
      },
      skipped: [
        ["items", 0],
        ["items", 2],
        ["items", 3],
        ["items", 5],
      ],
    });

    const allUnknown = {
      items: [{ type: "future_0" }, { type: "future_1" }, { type: "future_2" }],
    };
    const allResult = expectMatchesBaseline(schema, allUnknown);
    expect(allResult).toEqual({
      success: true,
      data: { items: [] },
      skipped: [
        ["items", 0],
        ["items", 1],
        ["items", 2],
      ],
    });
  });

  it("handles top-level arrays", () => {
    const schema = z.array(LeafItemSchema);
    const input = [
      { type: "text", text: "first" },
      { type: "future", extra: true },
      { type: "count", value: 2 },
    ];
    const result = expectMatchesBaseline(schema, input);
    expect(result).toEqual({
      success: true,
      data: [
        { type: "text", text: "first" },
        { type: "count", value: 2 },
      ],
      skipped: [[1]],
    });
  });

  it("handles nested arrays, mixed outer+inner skips, and 3-level nested arrays in document order", () => {
    const input = {
      version: 2,
      groups: [
        {
          kind: "bucket",
          id: "g0",
          items: [
            { type: "text", text: "a" },
            { type: "future_item" },
            { type: "count", value: 1 },
          ],
          tags: ["alpha", "gamma", "beta", "delta"],
        },
        {
          kind: "future_group",
          id: "g1",
        },
        {
          kind: "matrix",
          rows: [
            [{ type: "future_cell" }, { type: "text", text: "r0c1" }],
            [{ type: "count", value: 9 }, { type: "future_cell_2" }],
          ],
        },
      ],
      secondary: [
        { type: "future_sec_0" },
        { type: "text", text: "sec-1" },
        { type: "future_sec_2" },
      ],
    };

    const result = expectMatchesBaseline(EnvelopeSchema, input);
    expect(result).toEqual({
      success: true,
      data: {
        version: 2,
        groups: [
          {
            kind: "bucket",
            id: "g0",
            items: [
              { type: "text", text: "a" },
              { type: "count", value: 1 },
            ],
            tags: ["alpha", "beta"],
          },
          {
            kind: "matrix",
            rows: [[{ type: "text", text: "r0c1" }], [{ type: "count", value: 9 }]],
          },
        ],
        secondary: [{ type: "text", text: "sec-1" }],
      },
      skipped: [
        ["groups", 0, "items", 1],
        ["groups", 0, "tags", 1],
        ["groups", 0, "tags", 3],
        ["groups", 1],
        ["groups", 2, "rows", 0, 0],
        ["groups", 2, "rows", 1, 1],
        ["secondary", 0],
        ["secondary", 2],
      ],
    });
  });

  it("deduplicates multiple issues on the same element and keeps only outermost skipped paths", () => {
    // Plain union reports issues from every branch; synthetic validator also emits both
    // an outer element unknown-variant issue and a nested element unknown-variant issue,
    // plus out-of-order paths to verify sorting and outermost dominance.
    const schema = z.object({
      groups: z.array(
        z.object({
          kind: z.enum(["known"]),
          nested: z.array(z.object({ tag: z.enum(["a"]) })),
        }),
      ),
    });

    const input = {
      groups: [
        { kind: "known", nested: [{ tag: "a" }, { tag: "future_nested" }] },
        { kind: "future_group", nested: [{ tag: "future_inside_skipped_outer" }] },
        { kind: "known", nested: [{ tag: "future_nested_2" }, { tag: "a" }] },
      ],
    };

    // Wrap schema so first pass reverses issue order, exercising out-of-order sorting.
    let firstCall = true;
    const scrambledValidator: WireValidator<z.infer<typeof schema>> = {
      safeParse(value) {
        const res = schema.safeParse(value);
        if (!res.success && firstCall) {
          firstCall = false;
          const reversed = new z.ZodError(res.error.issues.toReversed());
          return { success: false, error: reversed };
        }
        return res;
      },
    };

    const baselineRes = baselineSafeParseSkippingUnknownVariants(
      {
        safeParse(value) {
          const res = schema.safeParse(value);
          if (!res.success && value === input) {
            return { success: false, error: new z.ZodError(res.error.issues.toReversed()) };
          }
          return res;
        },
      },
      input,
    );
    const actualRes = safeParseSkippingUnknownVariants(scrambledValidator, input);

    expect(actualRes).toEqual(baselineRes);
    expect(actualRes).toEqual({
      success: true,
      data: {
        groups: [
          { kind: "known", nested: [{ tag: "a" }] },
          { kind: "known", nested: [{ tag: "a" }] },
        ],
      },
      skipped: [
        ["groups", 0, "nested", 1],
        ["groups", 1],
        ["groups", 2, "nested", 0],
      ],
    });
  });

  it("preserves failure semantics for root unknown variants, missing tags, mixed errors, and retry failures", () => {
    // 1. Unknown variant outside any list
    const rootUnknown = expectMatchesBaseline(LeafItemSchema, { type: "future" });
    expect(rootUnknown.success).toBe(false);
    if (!rootUnknown.success) expect(rootUnknown.unknownVariant).toBe(true);

    // 2. Missing tag inside list is malformed, not unknownVariant
    const missingTag = expectMatchesBaseline(z.object({ items: z.array(LeafItemSchema) }), {
      items: [{ text: "no type" }],
    });
    expect(missingTag.success).toBe(false);
    if (!missingTag.success) expect(missingTag.unknownVariant).toBe(false);

    // 3. Root unknown variant + list unknown variant -> fails with unknownVariant: true
    const rootAndListSchema = z.object({
      mode: TagEnumSchema,
      items: z.array(LeafItemSchema),
    });
    const rootAndList = expectMatchesBaseline(rootAndListSchema, {
      mode: "future_mode",
      items: [{ type: "future_item" }],
    });
    expect(rootAndList.success).toBe(false);
    if (!rootAndList.success) expect(rootAndList.unknownVariant).toBe(true);

    // 4. Root unknown variant + malformed known item -> fails with unknownVariant: false
    const rootAndMalformed = expectMatchesBaseline(rootAndListSchema, {
      mode: "future_mode",
      items: [{ type: "text", text: 123 }],
    });
    expect(rootAndMalformed.success).toBe(false);
    if (!rootAndMalformed.success) expect(rootAndMalformed.unknownVariant).toBe(false);

    // 5. Retry fails (min length violated after skipping unknown variant)
    const minLenSchema = z.object({ items: z.array(LeafItemSchema).min(2) });
    const retryFail = expectMatchesBaseline(minLenSchema, {
      items: [{ type: "text", text: "ok" }, { type: "future" }],
    });
    expect(retryFail.success).toBe(false);
    if (!retryFail.success) expect(retryFail.unknownVariant).toBe(true);
  });

  it("handles plain z.union unknown variants", () => {
    const plainUnion = z.object({
      items: z.array(
        z.union([
          z.object({ kind: z.literal("a"), v: z.number() }),
          z.object({ kind: z.literal("b"), v: z.string() }),
        ]),
      ),
    });

    const input = {
      items: [
        { kind: "a", v: 1 },
        { kind: "future", v: true },
        { kind: "b", v: "hi" },
      ],
    };
    const result = expectMatchesBaseline(plainUnion, input);
    expect(result).toEqual({
      success: true,
      data: {
        items: [
          { kind: "a", v: 1 },
          { kind: "b", v: "hi" },
        ],
      },
      skipped: [["items", 1]],
    });
  });

  it("does not mutate input or any nested arrays/objects", () => {
    const keptItem = { type: "text", text: "untouched" };
    const input = {
      version: 1,
      groups: [
        {
          kind: "bucket",
          id: "g0",
          items: [keptItem, { type: "future_a" }],
          tags: ["alpha", "unknown_tag"],
        },
      ],
      secondary: [{ type: "future_b" }, { type: "count", value: 7 }],
    };
    const snapshot = structuredClone(input);

    const result = safeParseSkippingUnknownVariants(EnvelopeSchema, input);
    expect(result.success).toBe(true);
    expect(input).toEqual(snapshot);
  });
});
