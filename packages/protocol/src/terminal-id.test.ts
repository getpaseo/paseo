import { describe, expect, it } from "vitest";
import { createTerminalId } from "./terminal-id";

describe("createTerminalId", () => {
  it("mints trm_ and 16 lowercase hex characters, different each time", () => {
    const ids = Array.from({ length: 200 }, () => createTerminalId());

    for (const id of ids) expect(id).toMatch(/^trm_[0-9a-f]{16}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
