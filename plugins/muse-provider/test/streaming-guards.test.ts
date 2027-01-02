import { describe, expect, it } from "vitest";
import { parseFrame } from "../server/connection.js";
import { parseDelta, parseItemNotification, parseNotificationEnvelope } from "../server/session.js";
import {
  deltaSchema,
  frameSchema,
  itemNotificationSchema,
  notificationSchema,
} from "../server/wire.js";

function expectBothThrow(
  zodParse: (value: unknown) => unknown,
  guardParse: (value: unknown) => unknown,
  inputs: unknown[],
): void {
  for (const input of inputs) {
    expect(() => zodParse(input)).toThrow();
    expect(() => guardParse(input)).toThrow();
  }
}

describe("muse-provider streaming structural guards", () => {
  it("parseFrame matches frameSchema on valid frames", () => {
    const validFrames = [
      { jsonrpc: "2.0", method: "item/delta", params: { itemId: "i1", delta: "hi" } },
      { jsonrpc: "2.0", id: 1, result: { ok: true } },
      { jsonrpc: "2.0", id: "abc", result: null },
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      {
        jsonrpc: "2.0",
        id: 2,
        error: {
          code: -32020,
          message: "Not found",
          data: { kind: "sessionNotFound", reason: "gone", extra: 42 },
        },
      },
      { jsonrpc: "2.0" },
    ];
    for (const frame of validFrames) {
      expect(parseFrame(frame)).toEqual(frameSchema.parse(frame));
    }
  });

  it("parseFrame rejects the same malformed frames as frameSchema", () => {
    const invalidFrames: unknown[] = [
      null,
      undefined,
      "hello",
      123,
      [],
      {},
      { jsonrpc: "1.0" },
      { jsonrpc: "2.0", id: true },
      { jsonrpc: "2.0", id: {} },
      { jsonrpc: "2.0", id: Number.NaN },
      { jsonrpc: "2.0", id: Number.POSITIVE_INFINITY },
      { jsonrpc: "2.0", method: 42 },
      { jsonrpc: "2.0", error: null },
      { jsonrpc: "2.0", error: { code: "bad", message: "x" } },
      { jsonrpc: "2.0", error: { code: 1, message: 2 } },
      { jsonrpc: "2.0", error: { code: 1, message: "x", data: "nope" } },
      { jsonrpc: "2.0", error: { code: 1, message: "x", data: { kind: 1 } } },
      { jsonrpc: "2.0", error: { code: 1, message: "x", data: { reason: false } } },
    ];
    expectBothThrow((v) => frameSchema.parse(v), parseFrame, invalidFrames);
  });

  it("parseNotificationEnvelope matches notificationSchema on valid envelopes", () => {
    const valid = [
      {},
      { sessionId: "s1", viewCursor: "c1" },
      { sessionId: "s1", viewCursor: "c2", subagentOrigin: { parent: "p1" }, extra: true },
      { viewCursor: "c3", subagentOrigin: null },
      { sessionId: "s1", subagentOrigin: undefined },
    ];
    for (const raw of valid) {
      expect(parseNotificationEnvelope(raw)).toStrictEqual(notificationSchema.parse(raw));
    }
  });

  it("parseNotificationEnvelope rejects malformed envelopes", () => {
    const invalid: unknown[] = [null, [], "str", { sessionId: 123 }, { viewCursor: false }];
    expectBothThrow((v) => notificationSchema.parse(v), parseNotificationEnvelope, invalid);
  });

  it("parseDelta matches deltaSchema on valid deltas", () => {
    const valid = [
      { itemId: "i1", delta: "hello" },
      { itemId: "i2", field: "visibleOutput", delta: "world" },
      { itemId: "i3", field: undefined, delta: "", sessionId: "s1", viewCursor: "c1" },
    ];
    for (const raw of valid) {
      expect(parseDelta(raw)).toStrictEqual(deltaSchema.parse(raw));
    }
  });

  it("parseDelta rejects malformed deltas", () => {
    const invalid: unknown[] = [
      null,
      [],
      { delta: "hi" },
      { itemId: "i1" },
      { itemId: 1, delta: "hi" },
      { itemId: "i1", field: 123, delta: "hi" },
      { itemId: "i1", delta: null },
    ];
    expectBothThrow((v) => deltaSchema.parse(v), parseDelta, invalid);
  });

  it("parseItemNotification matches itemNotificationSchema on minimal and full items", () => {
    const valid = [
      {
        item: {
          itemId: "i1",
          revision: 0,
          kind: "assistantMessage",
          status: "inProgress",
        },
      },
      {
        sessionId: "s1",
        viewCursor: "c9",
        item: {
          itemId: "i2",
          revision: 3,
          childSessionId: "child-1",
          role: "explorer",
          objective: "search",
          message: "msg",
          entryId: "e1",
          kind: "toolCall",
          status: "completed",
          controlStatus: "ok",
          result: { errorKind: "timeout", ignored: true },
          turnId: null,
          commandId: "cmd-1",
          recordedAt: "2026-12-20T00:00:00Z",
          text: "hi",
          displayText: "HI",
          summary: ["a", "b"],
          tool: "shell",
          args: '{"command":"ls"}',
          callId: "call-1",
          commandText: "ls",
          visibleOutput: "out",
          exitCode: 0,
          fallbackText: "fb",
          failureReason: "none",
          patchRef: { id: "patch-1", extra: "drop" },
          tokensBefore: 123,
          extraTopLevel: "drop",
        },
      },
      {
        item: {
          itemId: "i3",
          revision: 1,
          kind: "assistantMessage",
          status: "completed",
          result: null,
          turnId: "t1",
        },
      },
    ];
    for (const raw of valid) {
      expect(parseItemNotification(raw)).toStrictEqual(itemNotificationSchema.parse(raw));
    }
  });

  it("parseItemNotification rejects malformed item notifications", () => {
    const invalid: unknown[] = [
      null,
      [],
      {},
      { item: null },
      { item: { itemId: "i1", revision: 1.5, kind: "k", status: "s" } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", summary: [1] } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", summary: "bad" } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", patchRef: {} } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", result: "bad" } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", result: { errorKind: 1 } } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", turnId: 9 } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", exitCode: "0" } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", tokensBefore: Number.NaN } },
      { item: { itemId: "i1", revision: 1, kind: "k", status: "s", text: 42 } },
    ];
    expectBothThrow((v) => itemNotificationSchema.parse(v), parseItemNotification, invalid);
  });
});
