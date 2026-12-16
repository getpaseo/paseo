import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { ComposerAttachment } from "@/attachments/types";
import {
  buildAgentAttachmentScopeKey,
  resetWorkspaceAttachmentsStore,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { submitAgentInput } from "@/composer/submit";
import { handoffCreatedAgentMessageSubmission } from "@/composer/submission/writer";
import { getReviewDraftComments, resetReviewDraftStore } from "@/review/store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import { createUserMessage } from "@/types/stream";
import { recoverInitialPrompt } from "./initial-prompt-recovery";

const serverId = "server-1";
const agentId = "agent-1";
const clientMessageId = "draft-1:initial-message";
const draftKey = buildDraftStoreKey({ serverId, agentId });
const image: ComposerAttachment = {
  kind: "image",
  metadata: {
    id: "image-1",
    mimeType: "image/png",
    storageType: "web-indexeddb",
    storageKey: "image-key",
    createdAt: 123,
  },
};

const chatHistory: ComposerAttachment = {
  kind: "chat_history",
  id: "history-1",
  attachment: { type: "text", mimeType: "text/plain", title: "Earlier chat", text: "context" },
  source: { serverId, agentId: "agent-0" },
};
const reviewComment = { filePath: "src/a.ts", side: "new", lineNumber: 3, body: "rename" } as const;
const review: ComposerAttachment = {
  kind: "review",
  reviewDraftKey: "review-1",
  commentCount: 1,
  attachment: {
    type: "review",
    mimeType: "application/paseo-review",
    cwd: "/repo",
    mode: "uncommitted",
    baseRef: null,
    comments: [
      {
        ...reviewComment,
        context: {
          hunkHeader: "@@ -1 +1 @@",
          targetLine: { oldLineNumber: null, newLineNumber: 3, type: "add", content: "a" },
          lines: [],
        },
      },
    ],
  },
};

type Timeline = Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>;

/** A host whose timeline for the new agent holds these prompts. */
function hostWithPrompts(clientMessageIds: string[]): Pick<DaemonClient, "fetchAgentTimeline"> {
  const entries = clientMessageIds.map((id) => ({
    item: { type: "user_message", text: "build this", messageId: id, clientMessageId: id },
  }));
  return {
    fetchAgentTimeline: async () => ({ entries, hasOlder: false }) as unknown as Timeline,
  };
}

const unreachableHost: Pick<DaemonClient, "fetchAgentTimeline"> = {
  fetchAgentTimeline: async () => {
    throw new Error("not connected");
  },
};

function recover(
  client: Pick<DaemonClient, "fetchAgentTimeline">,
  result: Promise<AgentSnapshotPayload> = Promise.reject(
    new Error("agent_request_outcome_unknown"),
  ),
  prompt: { text: string; attachments: ComposerAttachment[] } = {
    text: "build this",
    attachments: [image],
  },
) {
  return recoverInitialPrompt({
    client,
    creation: { result },
    serverId,
    agentId,
    prompt: { clientMessageId, ...prompt },
  });
}

function promptsInChat(): string[] {
  const session = useSessionStore.getState().sessions[serverId];
  const items = [
    ...(session?.agentStreamTail.get(agentId) ?? []),
    ...(session?.agentStreamHead.get(agentId) ?? []),
  ];
  return items.flatMap((item) => (item.kind === "user_message" ? [item.text] : []));
}

describe("recoverInitialPrompt", () => {
  beforeEach(() => {
    useDraftStore.setState({ drafts: {}, textReplacementRequestByDraftKey: {} });
    resetWorkspaceAttachmentsStore();
    resetReviewDraftStore();
    useSessionStore.getState().initializeSession(serverId, null as unknown as DaemonClient);
    handoffCreatedAgentMessageSubmission(
      serverId,
      agentId,
      createUserMessage({ clientMessageId, text: "build this", timestamp: new Date(0) }),
    );
  });

  afterEach(() => {
    useSessionStore.getState().clearSession(serverId);
  });

  it("puts a prompt the host lost back in the agent's composer and takes it out of the chat", async () => {
    expect(promptsInChat()).toEqual(["build this"]);

    await expect(recover(hostWithPrompts([]))).resolves.toBe(true);

    expect(useDraftStore.getState().getDraftInput(draftKey)).toEqual({
      text: "build this",
      attachments: [image],
    });
    expect(promptsInChat()).toEqual([]);
  });

  it("keeps a follow-up the user is already typing, after the lost prompt", async () => {
    useDraftStore.getState().editDraftText({ draftKey, text: "and test it" });

    await recover(hostWithPrompts([]));

    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe(
      "build this\n\nand test it",
    );
  });

  it("puts back the context a prompt without text was made of", async () => {
    await recover(hostWithPrompts([]), undefined, { text: "", attachments: [chatHistory, review] });

    // Only this agent's scope: its workspace shares the other one with every agent in it.
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope).toEqual({
      [buildAgentAttachmentScopeKey({ serverId, agentId })]: [chatHistory],
    });
    expect(getReviewDraftComments("review-1")).toEqual([expect.objectContaining(reviewComment)]);
  });

  it("keeps a follow-up whose send fails while the prompt is being recovered", async () => {
    const drafts = useDraftStore.getState();
    let failSend = (_error: Error): void => undefined;
    const followUp = submitAgentInput<ComposerAttachment>({
      draftKey,
      message: "and test it",
      attachments: [],
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: async () => undefined,
      submitMessage: () =>
        new Promise((_resolve, reject) => {
          failSend = reject;
        }),
      clearDraft: (lifecycle) => drafts.clearDraftInput({ draftKey, lifecycle }),
      setUserInput: (text) => drafts.replaceDraftText({ draftKey, text }),
      setAttachments: () => undefined,
      getDraftRevision: () => drafts.getDraftRevision(draftKey),
      setSendError: () => undefined,
      setIsProcessing: () => undefined,
    });
    let timelineRead = (): void => undefined;
    const read = new Promise<void>((resolve) => {
      timelineRead = resolve;
    });
    const host = hostWithPrompts([]);
    const recovery = recover({
      fetchAgentTimeline: async (...args) => {
        const timeline = await host.fetchAgentTimeline(...args);
        setTimeout(timelineRead, 0);
        return timeline;
      },
    });
    await read;
    failSend(new Error("offline"));

    await expect(followUp).resolves.toBe("failed");
    await expect(recovery).resolves.toBe(true);
    expect(drafts.getDraftInput(draftKey)?.text).toBe("build this\n\nand test it");
  });

  it("leaves a prompt the host recorded alone, so it is not sent twice", async () => {
    await expect(recover(hostWithPrompts([clientMessageId]))).resolves.toBe(false);

    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    expect(promptsInChat()).toEqual(["build this"]);
  });

  it("changes nothing when the host cannot say whether it has the prompt", async () => {
    await expect(recover(unreachableHost)).resolves.toBe(false);

    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    expect(promptsInChat()).toEqual(["build this"]);
  });

  it("changes nothing when the creation completes", async () => {
    const created = Promise.resolve({ id: agentId } as unknown as AgentSnapshotPayload);

    await expect(recover(hostWithPrompts([]), created)).resolves.toBe(false);

    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
  });
});
