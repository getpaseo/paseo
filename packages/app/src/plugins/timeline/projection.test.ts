import { describe, expect, it, vi } from "vitest";
import type { StreamItem } from "@/types/stream";
import type { TimelineItemTransform } from "./model";
import { projectPluginTimelineItems } from "./projection";

function thought(text: string, status: "loading" | "ready" = "loading"): StreamItem {
  return {
    kind: "thought",
    id: "thought-1",
    text,
    status,
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("plugin timeline projection", () => {
  it("exposes attachment presence and canonical uploaded images on user messages without leaking local storage keys", () => {
    const base = {
      kind: "user_message" as const,
      text: "Inspect this",
      messageId: "msg-1",
      clientMessageId: "msg-1",
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
    };
    const textOnly: StreamItem = { ...base, id: "u-text" };
    const localImage: StreamItem = {
      ...base,
      id: "u-local",
      images: [
        {
          id: "att-local",
          mimeType: "image/png",
          storageType: "desktop-file",
          storageKey: "/private/local/att-local.png",
          createdAt: 1,
        },
      ],
    };
    const uploadedImage: StreamItem = {
      ...base,
      id: "u-uploaded",
      images: [
        {
          id: "up-1",
          fileName: "shot.png",
          mimeType: "image/png",
          size: 128,
          path: "/home/.paseo/uploads/up-1.png",
          storageType: "daemon-upload",
        },
      ],
    };
    const fileAttachment: StreamItem = {
      ...base,
      id: "u-file",
      attachments: [
        {
          type: "uploaded_file",
          id: "file-1",
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 12,
          path: "/home/.paseo/uploads/file-1.txt",
        },
      ],
    };

    const seen: unknown[] = [];
    const transform: TimelineItemTransform = ({ item, sourceId }) => {
      if (item.type !== "user_message") return undefined;
      seen.push(item);
      if (item.hasAttachments) return undefined;
      return [
        {
          type: "plugin" as const,
          id: `${sourceId}/0`,
          pluginId: "user-card",
          kind: "card",
          version: 1,
          data: { text: item.text },
        },
      ];
    };

    const rows = projectPluginTimelineItems(
      [textOnly, localImage, uploadedImage, fileAttachment],
      transform,
    );

    const expectedIdentity = {
      type: "user_message",
      text: "Inspect this",
      messageId: "msg-1",
      clientMessageId: "msg-1",
    };
    expect(seen[0]).toEqual(expectedIdentity);
    expect(seen[1]).toEqual({ ...expectedIdentity, hasAttachments: true });
    expect(seen[2]).toEqual({
      ...expectedIdentity,
      hasAttachments: true,
      images: [
        {
          id: "up-1",
          fileName: "shot.png",
          mimeType: "image/png",
          size: 128,
          path: "/home/.paseo/uploads/up-1.png",
        },
      ],
    });
    expect(Object.isFrozen((seen[2] as { images: unknown[] }).images)).toBe(true);
    expect(seen[3]).toEqual({ ...expectedIdentity, hasAttachments: true });

    // Text-only message becomes a plugin card; attachment-bearing rows stay native.
    expect(rows[0]).toMatchObject({ kind: "plugin", itemKind: "card" });
    expect(rows[1]).toBe(localImage);
    expect(rows[2]).toBe(uploadedImage);
    expect(rows[3]).toBe(fileAttachment);
  });

  it.each(["message", "finished", "errored", "permission-required", "closed"] as const)(
    "preserves immutable agent-message provenance for %s cards",
    (event) => {
      const agentMessage = {
        event,
        sender: { id: "remote::reviewer", title: "QA question-timing #7014/#7000/#6809" },
        text: "The original message, including **Markdown**.",
      };
      const source: StreamItem = {
        kind: "tool_call",
        id: "message-1",
        timestamp: new Date("2026-01-01T00:00:00.000Z"),
        payload: {
          source: "agent",
          data: {
            provider: "codex",
            callId: "delivery-1",
            name: "agent_message",
            status: "completed",
            error: null,
            detail: { type: "plain_text", text: agentMessage.text, icon: "bot" },
            agentMessage,
          },
        },
      };
      const inspect: TimelineItemTransform = ({ item }) => {
        expect(item.type).toBe("tool_call");
        if (item.type !== "tool_call") throw new Error("Expected a tool call");
        expect(item.agentMessage).toEqual(agentMessage);
        expect(item.agentMessage).not.toBe(agentMessage);
        expect(Object.isFrozen(item.agentMessage)).toBe(true);
        expect(Object.isFrozen(item.agentMessage?.sender)).toBe(true);
        return undefined;
      };
      expect(projectPluginTimelineItems([source], inspect)).toEqual([source]);
      expect(Object.isFrozen(agentMessage.sender)).toBe(false);
    },
  );

  it("passes tool-call metadata to timeline transformers", () => {
    const source: StreamItem = {
      kind: "tool_call",
      id: "tool-intent",
      timestamp: new Date(0),
      payload: {
        source: "agent",
        data: {
          provider: "omp",
          callId: "call-1",
          name: "bash",
          status: "running",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          metadata: { intent: "Inspect files" },
        },
      },
    };
    const seen: unknown[] = [];
    const transform: TimelineItemTransform = ({ item }) => {
      if (item.type === "tool_call") seen.push(item.metadata?.intent);
      return undefined;
    };

    projectPluginTimelineItems([source], transform);

    expect(seen).toEqual(["Inspect files"]);
  });

  it("keeps repeated plugin output IDs distinct across source messages", () => {
    const transform: TimelineItemTransform = ({ item }) => [
      {
        type: "plugin",
        id: "part-0",
        pluginId: "split",
        kind: "part",
        version: 1,
        data: { text: item.type === "assistant_message" ? item.text : "" },
      },
    ];
    const first: StreamItem = {
      kind: "assistant_message",
      id: "message-1",
      text: "Short",
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
    };
    const second: StreamItem = { ...first, id: "message-2", text: "A much longer reply" };
    const rows = projectPluginTimelineItems([first, second], transform);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    expect(rows).toMatchObject([
      { source: { id: "message-1" }, pluginItemId: "part-0", data: { text: "Short" } },
      {
        source: { id: "message-2" },
        pluginItemId: "part-0",
        data: { text: "A much longer reply" },
      },
    ]);
    const updated = projectPluginTimelineItems(
      [{ ...second, text: "Updated reply" }],
      transform,
      "streaming",
    );
    expect(updated[0].id).toBe(rows[1].id);
    const completed = projectPluginTimelineItems([{ ...second, text: "Final reply" }], transform);
    expect(completed[0].id).toBe(rows[1].id);
    const prepended = projectPluginTimelineItems(
      [{ ...first, id: "older-message" }, first, second],
      transform,
    );
    expect(prepended.slice(1).map((row) => row.id)).toEqual(rows.map((row) => row.id));
  });

  it("keeps source and output ID separators unambiguous", () => {
    const rows = projectPluginTimelineItems(
      [
        { ...thought("First"), id: "message/a" },
        { ...thought("Second"), id: "message" },
      ],
      ({ sourceId }) => [
        {
          type: "plugin",
          id: sourceId === "message/a" ? "b" : "a/b",
          pluginId: "split",
          kind: "part",
          version: 1,
          data: null,
        },
      ],
    );
    expect(rows[0].id).not.toBe(rows[1].id);
  });

  it("does not expose mutable tool detail from stream state", () => {
    const detail = { type: "read" as const, filePath: "/repo/original.ts" };
    const source: StreamItem = {
      kind: "tool_call",
      id: "tool-1",
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          callId: "call-1",
          name: "Read",
          status: "completed",
          error: null,
          detail,
        },
      },
    };
    const mutateDetail: TimelineItemTransform = ({ item }) => {
      if (item.type === "tool_call" && item.detail.type === "read") {
        item.detail.filePath = "/repo/mutated.ts";
      }
      return undefined;
    };

    expect(() => projectPluginTimelineItems([source], mutateDetail)).toThrow(TypeError);
    expect(detail.filePath).toBe("/repo/original.ts");
  });

  it("projects a streaming reasoning row from its first delta", () => {
    const transform: TimelineItemTransform = vi.fn(({ item, phase, sourceId }) => [
      {
        type: "plugin" as const,
        id: `${sourceId}/0`,
        pluginId: "inline-thinking",
        kind: "reasoning",
        version: 1,
        data: { text: item.type === "reasoning" ? item.text : "", phase },
      },
    ]);

    expect(projectPluginTimelineItems([thought("First")], transform)).toMatchObject([
      {
        kind: "plugin",
        source: { kind: "thought", id: "thought-1" },
        pluginItemId: "thought-1/0",
        data: { text: "First", phase: "streaming" },
      },
    ]);
  });

  it("memoizes projection on the source row reference", () => {
    const source = thought("Stable");
    const transform: TimelineItemTransform = vi.fn(() => undefined);
    projectPluginTimelineItems([source], transform);
    projectPluginTimelineItems([source], transform);

    expect(transform).toHaveBeenCalledOnce();
  });

  it("preserves whether a notification row came from an agent error or a notice", () => {
    const transform: TimelineItemTransform = vi.fn(() => undefined);
    const timestamp = new Date("2026-01-01T00:00:00.000Z");

    projectPluginTimelineItems(
      [
        {
          kind: "notification",
          sourceType: "error",
          id: "error-1",
          level: "error",
          message: "Agent failed",
          timestamp,
        },
        {
          kind: "notification",
          sourceType: "notification",
          id: "notice-1",
          level: "error",
          message: "Extension reported an error",
          timestamp,
        },
      ],
      transform,
    );

    expect(transform).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ item: { type: "error", message: "Agent failed" } }),
    );
    expect(transform).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        item: {
          type: "notification",
          level: "error",
          message: "Extension reported an error",
        },
      }),
    );
  });

  it("reprojects when streaming produces a new source row", () => {
    const transform: TimelineItemTransform = vi.fn(() => undefined);
    projectPluginTimelineItems([thought("First")], transform);
    projectPluginTimelineItems([thought("First second")], transform);

    expect(transform).toHaveBeenCalledTimes(2);
  });

  it("filters and explodes source rows", () => {
    const source = thought("Split", "ready");
    const exploded = projectPluginTimelineItems([source], ({ sourceId }) => [
      {
        type: "plugin",
        id: `${sourceId}/left`,
        pluginId: "split",
        kind: "part",
        version: 1,
        data: { side: "left" },
      },
      {
        type: "plugin",
        id: `${sourceId}/right`,
        pluginId: "split",
        kind: "part",
        version: 1,
        data: { side: "right" },
      },
    ]);
    const filtered = projectPluginTimelineItems([source], () => []);

    expect(exploded).toMatchObject([
      { source: { id: "thought-1" }, pluginItemId: "thought-1/left" },
      { source: { id: "thought-1" }, pluginItemId: "thought-1/right" },
    ]);
    expect(new Set(exploded.map((item) => item.id)).size).toBe(2);
    expect(filtered).toEqual([]);
  });

  it("keeps the replaced reply on every card it was split into", () => {
    const source: StreamItem = {
      kind: "assistant_message",
      id: "assistant-1",
      messageId: "provider-msg-1",
      timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
      turnId: "turn-1",
      text: 'Summary\n\n```ui\nCard("Hi", [])\n```',
      timestamp: new Date("2026-01-01T00:00:02.000Z"),
    };
    const split: TimelineItemTransform = ({ sourceId }) => [
      {
        type: "plugin",
        id: `${sourceId}/text`,
        pluginId: "genui",
        kind: "genui-text",
        version: 1,
        data: { part: "text" },
      },
      {
        type: "plugin",
        id: `${sourceId}/card`,
        pluginId: "genui",
        kind: "genui-block",
        version: 1,
        data: { part: "card" },
      },
    ];
    const projected = projectPluginTimelineItems([source], split);

    expect(projected).toMatchObject([
      {
        kind: "plugin",
        pluginItemId: "assistant-1/text",
        timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
        turnId: "turn-1",
      },
      {
        kind: "plugin",
        pluginItemId: "assistant-1/card",
        timelineCursor: { epoch: "e1", seq: 7, anchorSeq: 7 },
        turnId: "turn-1",
      },
    ]);
    expect(projected.map((item) => item.kind === "plugin" && item.source)).toEqual([
      source,
      source,
    ]);
  });
});
