import { describe, expect, it } from "vitest";
import { terminalKillSchema, terminalSchema } from "./schema.js";
import { resolveTerminalId } from "./shared.js";

const semantic = { id: "trm_a1b2c3d4e5f60718", name: "Build" };
const legacy = { id: "3f1b2c64-8a1e-4d2f-9c3a-5b6d7e8f9a0b", name: "Shell" };

function resolve(query: string, entries = [semantic, legacy]) {
  const client = { terminals: { list: async () => ({ entries }) } };
  return resolveTerminalId(client as unknown as Parameters<typeof resolveTerminalId>[0], query);
}

function shortId(id: string): unknown {
  const [column] = terminalSchema.columns;
  const [killColumn] = terminalKillSchema.columns;
  if (typeof column?.field !== "function" || typeof killColumn?.field !== "function") {
    throw new Error("The ID column is not computed");
  }
  const listed = column.field({ id } as Parameters<typeof column.field>[0]);
  expect(killColumn.field({ terminalId: id, success: true })).toBe(listed);
  expect(String(listed).length).toBeLessThanOrEqual(Number(column.width));
  return listed;
}

describe("terminal short IDs", () => {
  it("keeps the prefix and eight random characters", () => {
    expect(shortId(semantic.id)).toBe("trm_a1b2c3d4");
  });

  it("shows eight characters of a legacy UUID", () => {
    expect(shortId(legacy.id)).toBe("3f1b2c64");
  });
});

describe("resolveTerminalId", () => {
  it.each(["trm_a1b2c3d4", "a1b2c3d4", "A1B2", "trm_a1b2c3d4e5f60718"])(
    "finds a prefixed terminal by %s",
    async (query) => {
      expect(await resolve(query)).toBe(semantic.id);
    },
  );

  it("finds a legacy terminal by the start of its UUID", async () => {
    expect(await resolve("3f1b")).toBe(legacy.id);
  });

  it("does not guess when a bare prefix matches a prefixed and a legacy id", async () => {
    const twin = { id: "a1b2c3d4-8a1e-4d2f-9c3a-5b6d7e8f9a0b", name: "Twin" };

    expect(await resolve("a1b2", [semantic, twin])).toBeNull();
  });

  it("still finds a terminal by name", async () => {
    expect(await resolve("build")).toBe(semantic.id);
  });
});
