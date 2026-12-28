import { describe, expect, it } from "vitest";
import { createTerminalId, formatShortTerminalId } from "./terminal-id";

describe("createTerminalId", () => {
  it("mints trm_ and 16 lowercase hex characters, different each time", () => {
    const ids = Array.from({ length: 200 }, () => createTerminalId());

    for (const id of ids) expect(id).toMatch(/^trm_[0-9a-f]{16}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("formatShortTerminalId", () => {
  it("keeps the trm_ prefix plus eight hex characters and truncates legacy UUIDs to eight", () => {
    expect(formatShortTerminalId("trm_0123456789abcdef")).toBe("trm_01234567");
    expect(formatShortTerminalId("550e8400-e29b-41d4-a716-446655440000")).toBe("550e8400");
  });
});
