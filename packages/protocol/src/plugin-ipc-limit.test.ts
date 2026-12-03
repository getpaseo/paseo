import { describe, expect, it } from "vitest";
import {
  PluginIpcLimitError,
  assertPluginIpcMessageSize,
  exceedsIpcByteLimit,
} from "./plugin-ipc-limit.js";

describe("exceedsIpcByteLimit", () => {
  it("accounts for UTF-8 strings, binary payloads, and nested objects", () => {
    expect(exceedsIpcByteLimit({ text: "hello" }, 1024)).toBe(false);
    expect(exceedsIpcByteLimit({ text: "é".repeat(40) }, 60)).toBe(true);
    expect(exceedsIpcByteLimit({ data: new Uint8Array(128) }, 100)).toBe(true);
    expect(exceedsIpcByteLimit({ data: new Uint8Array(64) }, 128)).toBe(false);
  });

  it("handles deeply nested objects and circular references without overflowing the stack", () => {
    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let index = 0; index < 15_000; index += 1) {
      deep = { child: deep };
    }
    expect(exceedsIpcByteLimit(deep, 1024)).toBe(true);

    const cyclic: Record<string, unknown> = { label: "cycle" };
    cyclic.self = cyclic;
    expect(exceedsIpcByteLimit(cyclic, 1024)).toBe(false);
  });

  it("throws PluginIpcLimitError with actionable message when exceeded", () => {
    expect(() => assertPluginIpcMessageSize({ text: "x".repeat(200) }, 100)).toThrow(
      PluginIpcLimitError,
    );
    expect(() => assertPluginIpcMessageSize({ text: "x".repeat(200) }, 100)).toThrow(
      /Start a new thread or reduce the provider response size/,
    );
  });

  it("rejects sparse huge arrays without copying entries and counts shared references when requested", () => {
    // 100M sparse slots would OOM if copied onto a stack before checking remainingBytes.
    const sparse: unknown[] = [];
    sparse.length = 100_000_000;
    expect(exceedsIpcByteLimit(sparse, 1024)).toBe(true);

    const shared = { text: "a".repeat(80) };
    const repeated = [shared, shared, shared];
    expect(exceedsIpcByteLimit(repeated, 128)).toBe(false);
    expect(exceedsIpcByteLimit(repeated, 128, { countSharedObjects: true })).toBe(true);

    // Circular refs with countSharedObjects still terminate cleanly.
    const cyclic: Record<string, unknown> = { label: "cycle" };
    cyclic.self = cyclic;
    expect(exceedsIpcByteLimit(cyclic, 1024, { countSharedObjects: true })).toBe(false);
  });
});
