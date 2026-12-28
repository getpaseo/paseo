import type { PaseoTerminal } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { renderTableRow } from "../../output/table.js";
import type { OutputSchema } from "../../output/index.js";
import { terminalKillSchema, terminalSchema } from "./schema.js";
import { resolveTerminalId } from "./shared.js";

function terminal(id: string, name: string): PaseoTerminal {
  return { id, name, cwd: "/workspace", workspaceId: "wks_test" };
}

const semantic = terminal("trm_a1b2c3d4e5f60718", "build");
const legacy = terminal("3f1b2c64-8a1e-4d2f-9c3a-5b6d7e8f9a0b", "tr");

function resolve(query: string, entries = [semantic, legacy]) {
  const client = { terminals: { list: async () => ({ entries, requestId: "list" }) } };
  return resolveTerminalId(client, query);
}

function renderedCells<T>(row: T, schema: OutputSchema<T>): string[] {
  const options = { format: "table", quiet: false, noHeaders: true, noColor: true } as const;
  return renderTableRow(row, schema, options).trim().split(/\s+/);
}

describe("terminal short IDs", () => {
  it.each([
    { kind: "a prefixed id", row: semantic, shown: "trm_a1b2c3d4" },
    { kind: "a legacy UUID", row: legacy, shown: "3f1b2c64" },
  ])("shows $kind as $shown", ({ row, shown }) => {
    expect(renderedCells(row, terminalSchema)).toContain(shown);
    expect(renderedCells({ terminalId: row.id, success: true }, terminalKillSchema)).toContain(
      shown,
    );
  });
});

describe("resolveTerminalId", () => {
  it.each(["trm_a1b2c3d4", "trm_a", "a1b2c3d4", "A1B2", "trm_a1b2c3d4e5f60718"])(
    "finds a prefixed terminal by %s",
    async (query) => {
      expect(await resolve(query)).toBe(semantic.id);
    },
  );

  it("finds a legacy terminal by the start of its UUID", async () => {
    expect(await resolve("3f1b")).toBe(legacy.id);
  });

  it("does not guess when a bare prefix matches a prefixed and a legacy id", async () => {
    const twin = terminal("a1b2c3d4-8a1e-4d2f-9c3a-5b6d7e8f9a0b", "twin");

    expect(await resolve("a1b2", [semantic, twin])).toBeNull();
  });

  it("finds a terminal by name", async () => {
    expect(await resolve("build")).toBe(semantic.id);
  });

  it("reads a name that the shared id prefix starts with as a name", async () => {
    expect(await resolve("tr")).toBe(legacy.id);
  });

  it.each(["t", "trm", "trm_"])("does not abbreviate an id to %s", async (query) => {
    expect(await resolve(query, [semantic])).toBeNull();
  });
});
