import { describe, expect, test } from "vitest";
import { mkdtemp, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiExtensionHost } from "./index.js";
import { PiHistoryMapper } from "../history-mapper.js";
import { parseToolArgs, parseToolResult } from "../tool-call-mapper.js";
import type { PiExtension } from "./contract.js";
import { PiPermissionResponseError } from "../extension-ui-answer.js";
import { PiExtensionHost } from "./host.js";

const throwingAdapter: PiExtension = {
  id: "throwing-test-adapter",
  createSession: () => ({
    mapToolCall: () => {
      throw new Error("tool failed");
    },
    mapDialog: () => {
      throw new Error("dialog failed");
    },
    respondToPermission: () => {
      throw new Error("response failed");
    },
    onToolStart: () => {
      throw new Error("start failed");
    },
    onToolEnd: () => {
      throw new Error("end failed");
    },
    mapCustomMessage: () => {
      throw new Error("custom failed");
    },
  }),
};

describe("Pi extension host", () => {
  test("streams appended child rows before the child completes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-pi-live-child-"));
    const file = join(dir, "child.jsonl");
    const received: string[] = [];
    const host = new PiExtensionHost([
      {
        id: "child",
        createSession: () => ({
          mapToolCall: () => ({
            subagents: [{ type: "upsert", id: "child-1", status: "running" }],
            childSessions: [{ id: "child-1", file }],
          }),
        }),
      },
    ]);
    try {
      host.follow((event) => {
        if (event.type === "provider_subagent" && event.event.type === "timeline") {
          received.push(JSON.stringify(event.event.item));
        }
      });
      host.mapToolCall({
        callId: "x",
        toolName: "child",
        args: {},
        status: "completed",
        result: null,
      });
      await appendFile(
        file,
        '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"BEGIN"}]}}\n',
      );
      await expect.poll(() => received.length).toBe(1);
      await appendFile(
        file,
        '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"DO',
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(received).toHaveLength(1);
      await appendFile(file, 'NE"}]}}\n');
      await expect.poll(() => received.length).toBe(2);
      expect(received.join(" ")).toContain("DONE");
    } finally {
      host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("names one launching call for a nested child, at launch and in later reports", () => {
    const upsert = { type: "upsert" as const, id: "child", toolCallId: "script/1" };
    const host = new PiExtensionHost([
      {
        id: "nested-launch",
        createSession: () => ({
          mapToolCall: () => ({ subagents: [{ ...upsert, status: "running" }] }),
          mapRuntimeNotification: () => ({ subagents: [{ ...upsert, status: "completed" }] }),
        }),
      },
    ]);
    const launch = host.mapToolCall({
      callId: "script/1",
      rowCallId: "script",
      toolName: "spawn",
      args: {},
      status: "running",
      result: null,
    });
    const report = host.mapRuntimeNotification("done");

    const running = { ...upsert, toolCallId: "script", status: "running" };
    const completed = { ...upsert, toolCallId: "script", status: "completed" };
    expect(launch?.subagents).toEqual([running]);
    expect(launch?.events).toEqual([{ type: "provider_subagent", provider: "pi", event: running }]);
    expect(report?.subagents).toEqual([completed]);
    expect(report?.events).toEqual([
      { type: "provider_subagent", provider: "pi", event: completed },
    ]);
  });

  test("declines a throwing adapter and preserves generic history", async () => {
    const host = createPiExtensionHost(undefined, [throwingAdapter]);
    const mapper = new PiHistoryMapper("pi", [], {}, host);
    const events = await mapper.mapMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "other", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "other",
        content: [{ type: "text", text: "ok" }],
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
    expect(events.filter((event) => event.type === "timeline")).toHaveLength(3);
    expect(await mapper.hydrate()).toEqual([]);
  });

  test("declines throwing lifecycle and dialog hooks", () => {
    const host = createPiExtensionHost(undefined, [throwingAdapter]);
    const call = {
      callId: "x",
      toolName: "other",
      args: {},
      status: "running" as const,
      result: null,
    };
    expect(host.onToolStart(call)).toBeUndefined();
    expect(() => host.onToolEnd(call)).not.toThrow();
    expect(
      host.mapDialog(
        {
          type: "extension_ui_request",
          id: "ui-1",
          method: "select",
          title: "Pick",
          options: ["A"],
        },
        "pi",
      ),
    ).toBeUndefined();
    expect(
      host.respondToPermission(
        { id: "ui-1", provider: "pi", kind: "question", title: "Pick", input: { questions: [] } },
        { behavior: "allow" },
      ),
    ).toBeUndefined();
    expect(
      host.mapCustomMessage({ role: "custom", customType: "other", content: "hello" }),
    ).toBeUndefined();
  });

  test("rethrows PiPermissionResponseError from respondToPermission without swallowing it", () => {
    const host = createPiExtensionHost(undefined, [
      {
        id: "rejecting-permission-adapter",
        createSession: () => ({
          respondToPermission: () => {
            throw new PiPermissionResponseError("must pick an offered option");
          },
        }),
      },
    ]);
    expect(() =>
      host.respondToPermission(
        { id: "ui-1", provider: "pi", kind: "question", title: "Pick", input: { questions: [] } },
        { behavior: "allow" },
      ),
    ).toThrow(PiPermissionResponseError);
  });

  test("rejected child hydration emits no events", async () => {
    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: () => ({ childSessions: [{ id: "child-1", file: "unused" }] }),
          }),
        },
      ],
      undefined,
      2 * 1024 * 1024,
      async () => {
        throw new Error("read failed");
      },
    );
    const output = host.mapToolCall({
      callId: "x",
      toolName: "other",
      args: {},
      status: "completed",
      result: null,
    });
    expect(await output?.hydration).toEqual([]);
  });

  test("limits total child reads during replay", async () => {
    const reads: string[] = [];
    const host = new PiExtensionHost(
      [
        {
          id: "child",
          createSession: () => ({
            mapToolCall: () => ({
              childSessions: Array.from({ length: 10 }, (_, index) => ({
                id: String(index),
                file: String(index),
              })),
            }),
          }),
        },
      ],
      undefined,
      16 * 1024 * 1024,
      async (id) => {
        reads.push(id);
        return [];
      },
    );
    const output = host.mapToolCall({
      callId: "x",
      toolName: "other",
      args: {},
      status: "completed",
      result: null,
    });
    await output?.hydration;
    expect(reads).toHaveLength(8);
  });
  test("claims a tool, declines an unrelated one, and maps history like live events", async () => {
    const host = createPiExtensionHost();
    const args = { agent: "scout", task: "Inspect files" };
    const result = parseToolResult({ content: [{ type: "text", text: "Found two files" }] });
    const live = host.mapToolCall({
      callId: "call-1",
      toolName: "subagent",
      args,
      status: "completed",
      result,
    });
    expect(live).toEqual(
      expect.objectContaining({
        detail: {
          type: "sub_agent",
          subAgentType: "scout",
          description: "Inspect files",
          log: "",
        },
      }),
    );
    expect(
      host.mapToolCall({
        callId: "call-2",
        toolName: "unrelated",
        args: {},
        status: "completed",
        result,
      }),
    ).toBeUndefined();

    const mapper = new PiHistoryMapper("pi");
    const events = await mapper.mapMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: args }],
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "subagent",
        content: [{ type: "text", text: "Found two files" }],
      },
    ]);
    const completed = events.find(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.status === "completed",
    );
    expect(
      completed?.type === "timeline" && completed.item.type === "tool_call"
        ? completed.item.detail
        : null,
    ).toEqual(live?.detail);
    expect(parseToolArgs("subagent", args).toolName).toBe("subagent");
  });
});
