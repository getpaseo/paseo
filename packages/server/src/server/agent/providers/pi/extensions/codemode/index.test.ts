import { describe, expect, test } from "vitest";
import { parseToolResult } from "../../tool-call-mapper.js";
import type { PiExtensionToolCall } from "../contract.js";
import { piCodemode } from "./index.js";

describe("Pi codemode card", () => {
  const script = "const page = await tools.fetch({ cursor: 1 });\nreturn page;";
  const header = "Script completed\nWall time 1.2 seconds\nOutput:\n";
  const mapCard = (rawResult: unknown, status: PiExtensionToolCall["status"] = "completed") =>
    piCodemode.createSession().mapToolCall?.({
      callId: "parent",
      toolName: "codemode",
      args: { code: script },
      status,
      result: parseToolResult(rawResult),
    });
  const card = (rawResult: unknown, status?: PiExtensionToolCall["status"]) =>
    mapCard(rawResult, status)?.detail;
  const call = (n: number, fields: Record<string, unknown> = {}) => ({
    id: `parent/${n}`,
    name: "fetch",
    args: `{"cursor":${n}}`,
    status: "ok",
    durationMs: 12.4,
    ...fields,
  });

  test("shows the script before anything has run", () => {
    expect(card(null, "running")).toEqual({ type: "plain_text", text: script });
  });

  test("shows calls as they run", () => {
    const partial = {
      content: [],
      details: { calls: [call(1), call(2, { status: "running", durationMs: undefined })] },
    };
    expect(card(partial, "running")).toEqual({
      type: "plain_text",
      label: "2 calls, 1 running",
      text: `${script}\n\n2 calls, 1 running\n✓ fetch {"cursor":1}  12ms\n… fetch {"cursor":2}`,
    });
  });

  test("shows why a call failed, on one line, above the output", () => {
    const result = {
      content: [
        { type: "text", text: header },
        { type: "text", text: "first line\nsecond line" },
      ],
      details: {
        calls: [
          call(1, { durationMs: 2500 }),
          call(2, { status: "error", error: "HTTP 500\n  retry later" }),
          call(3, { status: "cancelled", args: "" }),
        ],
      },
    };
    expect(card(result)).toEqual({
      type: "plain_text",
      label: "3 calls, 1 failed, 1 cancelled",
      text: [
        script,
        "",
        "3 calls, 1 failed, 1 cancelled",
        '✓ fetch {"cursor":1}  2.5s',
        '✗ fetch {"cursor":2}  12ms  HTTP 500 retry later',
        "⊘ fetch  12ms",
        "",
        "Output:",
        "first line",
        "second line",
      ].join("\n"),
    });
  });

  test("lists only the last calls of a long loop", () => {
    const calls = Array.from({ length: 1200 }, (_, index) => call(index + 1));
    const detail = card({ content: [{ type: "text", text: header }], details: { calls } });
    if (detail?.type !== "plain_text") throw new Error("Expected a plain text card");
    expect(detail.label).toBe("1,200 calls");
    expect(detail.text?.split("\n").slice(2)).toEqual([
      "",
      "1,200 calls",
      "… 1,192 earlier calls",
      ...Array.from({ length: 8 }, (_, index) => `✓ fetch {"cursor":${1193 + index}}  12ms`),
    ]);
  });

  test("leaves a failed script's output to the error section", () => {
    const failed = {
      content: [{ type: "text", text: "Script error:\nboom" }],
      details: { calls: [call(1)] },
    };
    expect(mapCard(failed, "failed")).toEqual({
      detail: {
        type: "plain_text",
        label: "1 call",
        text: `${script}\n\n1 call\n✓ fetch {"cursor":1}  12ms`,
      },
      error: "Script error:\nboom",
    });
  });

  test("shows output that has no call list", () => {
    expect(card({ content: [{ type: "text", text: `${header}done` }] })).toEqual({
      type: "plain_text",
      text: `${script}\n\nOutput:\ndone`,
    });
  });

  test("names a failure that came without text", () => {
    expect(mapCard(null, "failed")).toEqual({
      detail: { type: "plain_text", text: script },
      error: "Script failed",
    });
  });

  test("leaves other tools and unreadable input to the default card", () => {
    const { mapToolCall } = piCodemode.createSession();
    const base = { callId: "parent", status: "running", result: null } as const;
    expect(mapToolCall?.({ ...base, toolName: "bash", args: { code: script } })).toBeUndefined();
    expect(mapToolCall?.({ ...base, toolName: "codemode", args: null })).toBeUndefined();
  });
});
