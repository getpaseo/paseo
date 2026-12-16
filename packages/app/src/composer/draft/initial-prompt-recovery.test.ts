import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { ComposerAttachment } from "@/attachments/types";
import { handoffCreatedAgentMessageSubmission } from "@/composer/submission/writer";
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
) {
  return recoverInitialPrompt({
    client,
    creation: { result },
    serverId,
    agentId,
    prompt: { clientMessageId, text: "build this", attachments: [image] },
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
