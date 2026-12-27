import { describe, expect, it } from "vitest";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { PendingCreateAttempt } from "@/stores/create-flow-store";
import type { AttachmentMetadata } from "@/attachments/types";
import type { ChatHistoryContextAttachment } from "@/attachments/types";
import { buildForkPreviewStreamItems, DRAFT_CAPABILITIES, resolveDraftTimeline } from "./timeline";

const image: AttachmentMetadata = {
  id: "image-1",
  mimeType: "image/png",
  storageType: "web-indexeddb",
  storageKey: "image-key",
  createdAt: 123,
};
const attachment = {
  type: "review",
  cwd: "/repo",
  summary: "Review",
} as unknown as AgentAttachment;

function pendingAttempt(overrides: Partial<PendingCreateAttempt> = {}): PendingCreateAttempt {
  return {
    draftId: "draft-1",
    serverId: "server-1",
    agentId: null,
    clientMessageId: "draft-1:initial-message",
    text: "build this",
    timestamp: Date.parse("2026-05-25T00:00:00.000Z"),
    lifecycle: "active",
    images: [image],
    attachments: [attachment],
    ...overrides,
  };
}

describe("resolveDraftTimeline", () => {
  it("shows the sent prompt pending with the turn working", () => {
    const timeline = resolveDraftTimeline({
      pending: pendingAttempt(),
      serverId: "server-1",
      tabId: "tab-1",
      cwd: "/repo",
    });

    expect(timeline?.agent).toEqual({
      serverId: "server-1",
      id: "tab-1",
      status: "running",
      cwd: "/repo",
      capabilities: DRAFT_CAPABILITIES,
    });
    expect(timeline?.streamItems).toEqual([
      {
        kind: "user_message",
        id: "draft-1:initial-message",
        clientMessageId: "draft-1:initial-message",
        text: "build this",
        timestamp: new Date("2026-05-25T00:00:00.000Z"),
        images: [image],
        attachments: [attachment],
      },
    ]);
    expect(timeline?.pendingMessageSubmissions).toEqual([
      { clientMessageId: "draft-1:initial-message" },
    ]);
    expect(timeline?.turnPresentation.isActive).toBe(true);
  });

  it("keeps the prompt once the agent is created, until the tab retargets", () => {
    const timeline = resolveDraftTimeline({
      pending: pendingAttempt({ lifecycle: "sent", agentId: "agent-1" }),
      serverId: "server-1",
      tabId: "tab-1",
      cwd: "/repo",
    });

    expect(timeline?.streamItems).toHaveLength(1);
  });

  it("shows only the working turn for a prompt without content", () => {
    const timeline = resolveDraftTimeline({
      pending: pendingAttempt({ text: "", images: undefined, attachments: undefined }),
      serverId: "server-1",
      tabId: "tab-1",
      cwd: "/repo",
    });

    expect(timeline?.streamItems).toEqual([]);
    expect(timeline?.turnPresentation.isActive).toBe(true);
  });

  it("shows no timeline before a prompt is sent, after it fails, or on another host", () => {
    const base = { serverId: "server-1", tabId: "tab-1", cwd: "/repo" };

    expect(resolveDraftTimeline({ ...base, pending: undefined })).toBeNull();
    expect(
      resolveDraftTimeline({ ...base, pending: pendingAttempt({ lifecycle: "abandoned" }) }),
    ).toBeNull();
    expect(
      resolveDraftTimeline({ ...base, pending: pendingAttempt({ serverId: "server-2" }) }),
    ).toBeNull();
    expect(resolveDraftTimeline({ ...base, cwd: null, pending: pendingAttempt() })).toBeNull();
  });
});

describe("fork draft preview", () => {
  const forkHistory: ChatHistoryContextAttachment = {
    kind: "chat_history",
    id: "chat_history:draft-1",
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      text: "<chat-history-summary></chat-history-summary>",
      forkSource: { agentId: "source-agent", cursor: { epoch: "e", seq: 2 } },
    },
    inherited: {
      items: [
        { type: "user_message", text: "Hi" },
        { type: "assistant_message", text: "Hello!", messageId: "a-1" },
      ],
      forkedAt: "2026-05-25T00:00:00.000Z",
    },
    source: { serverId: "server-1", agentId: "source-agent" },
  };

  it("shows the copied messages closed by the fork marker", () => {
    const items = buildForkPreviewStreamItems({
      draftId: "draft-1",
      attachment: forkHistory,
      provider: "claude",
    });
    expect(items.map((item) => item.kind)).toEqual([
      "user_message",
      "assistant_message",
      "provider_switch",
    ]);
    expect(items[2]).toMatchObject({ fork: { sourceAgentId: "source-agent" } });
    expect(items.map((item) => item.timestamp.toISOString())).toEqual([
      "2026-05-25T00:00:00.000Z",
      "2026-05-25T00:00:00.000Z",
      "2026-05-25T00:00:00.000Z",
    ]);
    expect(
      buildForkPreviewStreamItems({
        draftId: "draft-1",
        attachment: undefined,
        provider: "claude",
      }),
    ).toEqual([]);
  });

  it("keeps each copied message's own time, so the preview's turn timing matches the copy", () => {
    const items = buildForkPreviewStreamItems({
      draftId: "draft-1",
      attachment: {
        ...forkHistory,
        inherited: {
          ...forkHistory.inherited!,
          timestamps: ["2026-05-24T23:59:50.000Z", "2026-05-24T23:59:57.000Z"],
        },
      },
      provider: "claude",
    });
    expect(items.map((item) => item.timestamp.toISOString())).toEqual([
      "2026-05-24T23:59:50.000Z",
      "2026-05-24T23:59:57.000Z",
      "2026-05-25T00:00:00.000Z",
    ]);
  });

  it("shows the preview before anything is sent, read-only", () => {
    const forkPreview = buildForkPreviewStreamItems({
      draftId: "draft-1",
      attachment: forkHistory,
      provider: "claude",
    });
    const idle = resolveDraftTimeline({
      pending: undefined,
      serverId: "server-1",
      tabId: "tab-1",
      cwd: "/repo",
      forkPreview,
    });
    expect(idle?.agent.status).toBe("idle");
    expect(idle?.streamItems).toEqual(forkPreview);
    expect(idle?.pendingMessageSubmissions).toEqual([]);
    expect(idle?.readOnly).toBe(true);

    const sending = resolveDraftTimeline({
      pending: pendingAttempt(),
      serverId: "server-1",
      tabId: "tab-1",
      cwd: "/repo",
      forkPreview,
    });
    expect(sending?.agent.status).toBe("running");
    expect(sending?.streamItems.slice(0, 3)).toEqual(forkPreview);
    expect(sending?.streamItems[3]).toMatchObject({ kind: "user_message", text: "build this" });
    expect(sending?.readOnly).toBe(true);
  });
});
