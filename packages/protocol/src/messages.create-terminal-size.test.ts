import { describe, expect, it } from "vitest";
import { CreateTerminalRequestSchema } from "./messages";

const base = {
  type: "create_terminal_request" as const,
  cwd: "/work/repo",
  requestId: "req-1",
};

// The optional size field stays accepted permanently: released v0.1.107 clients send it, newer
// app clients don't, and programmatic callers may. These tests pin that contract.
describe("CreateTerminalRequest size", () => {
  it("parses a request without a size (old client / back-compat)", () => {
    const parsed = CreateTerminalRequestSchema.parse({ ...base });
    expect(parsed).toEqual(base);
  });

  it("parses a request carrying a viewport size", () => {
    const parsed = CreateTerminalRequestSchema.parse({ ...base, size: { rows: 55, cols: 136 } });
    expect(parsed.size).toEqual({ rows: 55, cols: 136 });
  });

  it("parses an optional terminal creation palette", () => {
    const defaultColors = {
      foreground: "#18181b",
      background: "#ffffff",
      cursor: "#18181b",
    };
    const parsed = CreateTerminalRequestSchema.parse({ ...base, defaultColors });
    expect(parsed.defaultColors).toEqual(defaultColors);
  });

  it("rejects non-hex terminal colors", () => {
    expect(() =>
      CreateTerminalRequestSchema.parse({
        ...base,
        defaultColors: { foreground: "rgb(24 24 27)", background: "#ffffff" },
      }),
    ).toThrow();
  });

  it("rejects a non-positive or non-integer size", () => {
    expect(() =>
      CreateTerminalRequestSchema.parse({ ...base, size: { rows: 0, cols: 80 } }),
    ).toThrow();
    expect(() =>
      CreateTerminalRequestSchema.parse({ ...base, size: { rows: 24, cols: -1 } }),
    ).toThrow();
    expect(() =>
      CreateTerminalRequestSchema.parse({ ...base, size: { rows: 24.5, cols: 80 } }),
    ).toThrow();
  });
});

describe("CreateTerminalRequest terminalId", () => {
  it.each([
    "3f1b2c64-8a1e-4d2f-9c3a-5b6d7e8f9a0b",
    "trm_0123456789abcdef",
    "term_custom_1",
    "my-opaque-id",
    "x".repeat(256),
  ])("keeps the client-chosen id %s", (terminalId) => {
    expect(CreateTerminalRequestSchema.parse({ ...base, terminalId }).terminalId).toBe(terminalId);
  });

  it.each([
    "",
    "   ",
    "x".repeat(257),
    " term_a",
    "term_a ",
    "term_a\n",
    "term a",
    "term\u0000a",
    "../term",
    "term;ls",
    "$HOME",
    "term=a",
    "térm",
  ])("rejects the id %j", (terminalId) => {
    expect(() => CreateTerminalRequestSchema.parse({ ...base, terminalId })).toThrow();
  });
});
