import { describe, expect, test } from "vitest";
import { ensureValidJson } from "./json-utils.js";

describe("ensureValidJson", () => {
  test("omits object properties whose value is undefined while keeping explicit null", () => {
    const result = ensureValidJson({
      present: "ok",
      missing: undefined,
      explicitNull: null,
      nested: { keep: 1, drop: undefined },
    });

    expect(result).toEqual({
      present: "ok",
      explicitNull: null,
      nested: { keep: 1 },
    });
    const record = result as Record<string, unknown>;
    expect("missing" in record).toBe(false);
    expect("drop" in (record.nested as Record<string, unknown>)).toBe(false);
  });

  test("converts undefined array elements and top-level undefined to null", () => {
    expect(ensureValidJson([1, undefined, null, "x"])).toEqual([1, null, null, "x"]);
    expect(ensureValidJson(undefined)).toBeNull();
  });

  test("converts Date and bigint and rejects circular references", () => {
    const date = new Date("2026-12-20T00:00:00.000Z");
    expect(ensureValidJson({ date, count: 42n })).toEqual({
      date: "2026-12-20T00:00:00.000Z",
      count: "42",
    });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => ensureValidJson(circular)).toThrow("Cannot serialize circular structure to JSON");
  });
});
