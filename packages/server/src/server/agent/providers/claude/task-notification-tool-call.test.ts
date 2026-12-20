import { describe, expect, it } from "vitest";

import {
  assignTaskNotificationReplayIds,
  coerceTaskNotificationHistoryRecordToSystemMessage,
  isTaskNotificationUserContent,
  mapTaskNotificationSystemRecordToToolCall,
  mapTaskNotificationUserContentToToolCall,
  readTaskNotificationOutcomeFromHistoryRecord,
  readTaskNotificationToolUseIdFromHistoryRecord,
} from "./task-notification-tool-call.js";

async function collectAsync<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of iterable) {
    result.push(item);
  }
  return result;
}

async function* fromArray<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

describe("task-notification-tool-call", () => {
  it.each([undefined, "ordinary queued prompt"])(
    "ignores queue bookkeeping without a task notification (%s)",
    (content) => {
      expect(
        mapTaskNotificationSystemRecordToToolCall({
          type: "queue-operation",
          operation: "enqueue",
          content,
        }),
      ).toBeNull();
    },
  );
  it("detects task notification user content in string payloads", () => {
    expect(
      isTaskNotificationUserContent(
        "<task-notification>\n<task-id>bg-1</task-id>\n</task-notification>",
      ),
    ).toBe(true);
    expect(isTaskNotificationUserContent("hello")).toBe(false);
  });

  it("detects and validates array user content blocks strictly", () => {
    expect(
      isTaskNotificationUserContent([
        { type: "text", text: "  <task-notification><task-id>bg-1</task-id></task-notification> " },
      ]),
    ).toBe(true);
    expect(
      isTaskNotificationUserContent([
        {
          type: "tool_result",
          input: "<task-notification><task-id>bg-2</task-id></task-notification>",
        },
      ]),
    ).toBe(true);
    // Rejects entire array if any block has non-string text or input or is non-record (matching Zod)
    expect(
      isTaskNotificationUserContent([
        { type: "text", text: "<task-notification><task-id>bg-1</task-id></task-notification>" },
        { type: "tool_use", input: { command: "ls" } },
      ]),
    ).toBe(false);
    expect(
      isTaskNotificationUserContent([
        { type: "text", text: "<task-notification><task-id>bg-1</task-id></task-notification>" },
        null,
      ]),
    ).toBe(false);
    expect(
      isTaskNotificationUserContent([
        { type: "text", text: "<task-notification><task-id>bg-1</task-id></task-notification>" },
        { type: "text", text: 42 },
      ]),
    ).toBe(false);
  });

  it("maps user content to completed synthetic tool call", () => {
    const content =
      "<task-notification>\n<task-id>bg-1</task-id>\n<status>completed</status>\n</task-notification>";
    const item = mapTaskNotificationUserContentToToolCall({
      content,
      messageId: "task-note-user-1",
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: "task_notification_task-note-user-1",
      name: "task_notification",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "Background task completed",
        icon: "wrench",
        text: content,
      },
      metadata: {
        synthetic: true,
        source: "claude_task_notification",
        taskId: "bg-1",
        status: "completed",
      },
    });
  });

  it("maps array user content with underscore tags and rejects invalid input envelopes", () => {
    const item = mapTaskNotificationUserContentToToolCall({
      content: [
        {
          type: "text",
          text: "  <task-notification><task-id>bg-9</task-id><tool_use_id>tu_9</tool_use_id><status>cancelled</status></task-notification>  ",
        },
        {
          type: "text",
          input: " <output_file>/tmp/out.log</output_file> ",
        },
      ],
      messageId: null,
      notificationId: "custom-notif-id",
    });

    expect(item).toMatchObject({
      type: "tool_call",
      callId: "custom-notif-id",
      status: "canceled",
      error: null,
      metadata: {
        taskId: "bg-9",
        toolUseId: "tu_9",
        status: "cancelled",
        outputFile: "/tmp/out.log",
      },
    });

    expect(
      mapTaskNotificationUserContentToToolCall({
        content: "<task-notification><task-id>bg-9</task-id></task-notification>",
        messageId: 123 as unknown as string,
      }),
    ).toBeNull();
    expect(
      mapTaskNotificationUserContentToToolCall({
        content: "<task-notification><task-id>bg-9</task-id></task-notification>",
        notificationId: null as unknown as string,
      }),
    ).toBeNull();
    expect(
      mapTaskNotificationUserContentToToolCall(null as unknown as { content: unknown }),
    ).toBeNull();
  });

  it("maps system task notification to failed synthetic tool call", () => {
    const item = mapTaskNotificationSystemRecordToToolCall({
      type: "system",
      subtype: "task_notification",
      uuid: "task-note-system-1",
      task_id: "bg-fail-1",
      status: "failed",
      summary: "Background task failed",
      output_file: "/tmp/bg-fail-1.txt",
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: "task_notification_task-note-system-1",
      name: "task_notification",
      status: "failed",
      error: { message: "Background task failed" },
      detail: {
        type: "plain_text",
        label: "Background task failed",
        icon: "wrench",
        text: "Background task failed",
      },
      metadata: {
        synthetic: true,
        source: "claude_task_notification",
        taskId: "bg-fail-1",
        status: "failed",
        outputFile: "/tmp/bg-fail-1.txt",
      },
    });
  });

  it("returns null for non-task system records and malformed system records", () => {
    expect(mapTaskNotificationSystemRecordToToolCall({ subtype: "init" })).toBeNull();
    expect(
      mapTaskNotificationSystemRecordToToolCall({
        type: "system",
        subtype: "task_notification",
        uuid: 123,
        task_id: "bg-1",
      }),
    ).toBeNull();
    expect(
      mapTaskNotificationSystemRecordToToolCall({
        type: "system",
        subtype: "task_notification",
        task_id: "bg-1",
        message: "not-an-object",
      }),
    ).toBeNull();
  });

  it("keeps notifications without task IDs distinct by their message IDs", () => {
    const items = ["message-1", "message-2"].map((messageId) =>
      mapTaskNotificationUserContentToToolCall({
        content: "<task-notification><status>completed</status></task-notification>",
        messageId,
      }),
    );
    expect(items.map((item) => item?.callId)).toEqual([
      "task_notification_message-1",
      "task_notification_message-2",
    ]);
  });

  it("assigns deterministic replay IDs across mixed transcript records and preserves passthrough fields", async () => {
    const assistantEntry = {
      type: "assistant",
      uuid: "a-1",
      message: { content: [{ type: "text", text: "hi" }] },
    };
    const progressEntry = { type: "progress", data: { step: 1 } };
    const plainUserEntry = {
      type: "user",
      uuid: "u-1",
      message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }] },
    };
    const malformedUserEntry = {
      type: "user",
      uuid: 999,
      message: { content: "<task-notification><task-id>bg-bad</task-id></task-notification>" },
    };
    const xmlBody =
      "<task-notification>\n<task-id>bg-42</task-id>\n<tool-use-id>tu-42</tool-use-id>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>";
    const queueEnqueue = {
      type: "queue-operation",
      operation: "enqueue",
      content: xmlBody,
      extraField: "keep-me",
    };
    const userDelivery1 = {
      type: "user",
      uuid: "u-2",
      origin: { kind: "not-matching-still-passes-catch" },
      message: { content: xmlBody },
      passthroughFlag: true,
    };
    const userDelivery2 = {
      type: "user",
      uuid: "u-3",
      message: { content: [{ type: "text", text: xmlBody }] },
    };
    const systemRecord = {
      type: "system",
      subtype: "task_notification",
      uuid: "s-1",
      task_id: "bg-42",
      tool_use_id: "tu-42",
      status: "completed",
      summary: "Done",
      extraSystem: 7,
    };
    const noTaskIdRecord = {
      type: "user",
      uuid: "u-4",
      message: { content: "<task-notification><status>completed</status></task-notification>" },
    };

    const entries: unknown[] = [
      null,
      "raw-string",
      assistantEntry,
      progressEntry,
      plainUserEntry,
      malformedUserEntry,
      queueEnqueue,
      userDelivery1,
      userDelivery2,
      systemRecord,
      noTaskIdRecord,
    ];

    const out = await collectAsync(assignTaskNotificationReplayIds(fromArray(entries)));
    expect(out).toHaveLength(entries.length);

    // Non-matching and malformed entries pass through with exact reference identity
    expect(out[0]).toBeNull();
    expect(out[1]).toBe("raw-string");
    expect(out[2]).toBe(assistantEntry);
    expect(out[3]).toBe(progressEntry);
    expect(out[4]).toBe(plainUserEntry);
    expect(out[5]).toBe(malformedUserEntry);
    expect(out[10]).toBe(noTaskIdRecord);

    // Matching entries get deterministic replay IDs and preserve passthrough properties
    const qOut = out[6] as Record<string, unknown>;
    const u1Out = out[7] as Record<string, unknown>;
    const u2Out = out[8] as Record<string, unknown>;
    const sOut = out[9] as Record<string, unknown>;

    expect(qOut.extraField).toBe("keep-me");
    expect(u1Out.passthroughFlag).toBe(true);
    expect(sOut.extraSystem).toBe(7);

    // Queue enqueue, user delivery 1, and structured system record share the same canonical signature & occurrence 1
    expect(qOut.notificationId).toMatch(/^task_notification_[0-9a-f]{40}_1$/);
    expect(u1Out.notificationId).toBe(qOut.notificationId);
    expect(sOut.notificationId).toBe(qOut.notificationId);
    // Second identical user delivery increments occurrence to 2
    expect(u2Out.notificationId).toBe(String(u1Out.notificationId).replace(/_1$/, "_2"));
  });

  it("reads toolUseId, outcomes, and coerces system messages consistently", () => {
    const xml =
      "<task-notification><task-id>bg-7</task-id><tool-use-id>tu-7</tool-use-id><status>canceled</status><summary>Stopped by user</summary></task-notification>";

    expect(
      readTaskNotificationToolUseIdFromHistoryRecord({
        type: "user",
        message: { content: xml },
      }),
    ).toBe("tu-7");
    expect(
      readTaskNotificationToolUseIdFromHistoryRecord({
        type: "assistant",
        message: { content: xml },
      }),
    ).toBeNull();

    // User outcome requires origin.kind === "task-notification"
    expect(
      readTaskNotificationOutcomeFromHistoryRecord({
        type: "user",
        uuid: "u-7",
        message: { content: xml },
      }),
    ).toBeNull();
    expect(
      readTaskNotificationOutcomeFromHistoryRecord({
        type: "user",
        uuid: "u-7",
        origin: { kind: "task-notification" },
        message: { content: xml },
      }),
    ).toEqual({
      notificationId: undefined,
      messageId: "u-7",
      taskIds: ["bg-7"],
      toolUseId: "tu-7",
      status: "canceled",
      summary: "Stopped by user",
      outputFile: null,
      rawText: xml,
    });

    // Queue outcome rejects surrounding text outside <task-notification>...</task-notification>
    expect(
      readTaskNotificationOutcomeFromHistoryRecord({
        type: "queue-operation",
        content: `prefix ${xml}`,
      }),
    ).toBeNull();
    expect(
      readTaskNotificationOutcomeFromHistoryRecord({
        type: "queue-operation",
        uuid: "q-7",
        content: `  ${xml}  `,
      }),
    ).toMatchObject({
      messageId: "q-7",
      taskIds: ["bg-7"],
      toolUseId: "tu-7",
    });

    expect(
      coerceTaskNotificationHistoryRecordToSystemMessage({
        type: "queue-operation",
        uuid: "q-7",
        content: xml,
      }),
    ).toEqual({
      type: "system",
      subtype: "task_notification",
      uuid: "q-7",
      task_id: "bg-7",
      status: "stopped",
      summary: "Stopped by user",
      content: xml,
    });
  });
});
