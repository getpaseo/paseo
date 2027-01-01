import { afterEach, expect, test } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import type { UserMessageItem } from "@/types/stream";
import { getActiveMessageSubmissions } from "./model";
import {
  createMessageSubmissionWriter,
  showDaemonSentAgentMessage,
  updateShownAgentMessage,
  withdrawDaemonSentAgentMessage,
} from "./writer";

const CANONICAL_ONLY_SERVER_ID = "canonical-only";
const DAEMON_SENT_SERVER_ID = "daemon-sent";

function submittedMessage(clientMessageId: string): UserMessageItem {
  return {
    kind: "user_message",
    id: clientMessageId,
    clientMessageId,
    text: "hello",
    timestamp: new Date("2026-07-31T10:00:00.000Z"),
  };
}

function initializeSession(serverId: string, features: Record<string, boolean>): void {
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null as unknown as DaemonClient);
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: null,
    version: "0.2.6",
    features,
  });
}

function submissionIds(serverId: string): string[] {
  return (
    useSessionStore.getState().sessions[serverId]?.messageSubmissions.get("agent-1") ?? []
  ).map((submission) => submission.clientMessageId);
}

afterEach(() => {
  useSessionStore.getState().clearSession(CANONICAL_ONLY_SERVER_ID);
  useSessionStore.getState().clearSession(DAEMON_SENT_SERVER_ID);
});

test("tracks submissions when canonical prompts are supported", () => {
  initializeSession(CANONICAL_ONLY_SERVER_ID, { canonicalSubmittedPrompts: true });

  createMessageSubmissionWriter(CANONICAL_ONLY_SERVER_ID).begin(
    "agent-1",
    submittedMessage("canonical-only-message"),
  );

  expect(submissionIds(CANONICAL_ONLY_SERVER_ID)).toEqual(["canonical-only-message"]);
});

test("daemon-sent messages track, deduplicate, attach images, withdraw before ack, and persist after ack", () => {
  const reset = () => {
    useSessionStore.getState().clearSession(DAEMON_SENT_SERVER_ID);
    initializeSession(DAEMON_SENT_SERVER_ID, { canonicalSubmittedPrompts: true });
  };
  const session = () => useSessionStore.getState().sessions[DAEMON_SENT_SERVER_ID]!;
  const tailIds = () =>
    session()
      .agentStreamTail.get("agent-1")
      ?.map((item) => item.id) ?? [];

  reset();
  showDaemonSentAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", submittedMessage("first-prompt"));
  showDaemonSentAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", submittedMessage("first-prompt"));
  expect(tailIds()).toEqual(["first-prompt"]);
  expect(
    getActiveMessageSubmissions(session().messageSubmissions.get("agent-1")).map(
      (s) => s.clientMessageId,
    ),
  ).toEqual(["first-prompt"]);
  expect(selectAgentTurnPresentation(session(), "agent-1").isActive).toBe(true);

  withdrawDaemonSentAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", "first-prompt");
  expect(submissionIds(DAEMON_SENT_SERVER_ID)).toEqual([]);
  expect(tailIds()).toEqual([]);
  expect(selectAgentTurnPresentation(session(), "agent-1").isActive).toBe(false);

  // After canonical ack, withdraw keeps the message and re-showing is a no-op.
  showDaemonSentAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", submittedMessage("first-prompt"));
  useSessionStore.getState().setAgentStreamState(DAEMON_SENT_SERVER_ID, "agent-1", {
    acknowledgedClientMessageIds: ["first-prompt"],
  });
  expect(submissionIds(DAEMON_SENT_SERVER_ID)).toEqual([]);
  withdrawDaemonSentAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", "first-prompt");
  expect(tailIds()).toEqual(["first-prompt"]);

  // Updating images preserves canonical messageId and ignores unknown ids.
  reset();
  const image = {
    id: "image-1",
    mimeType: "image/png",
    storageType: "web-indexeddb" as const,
    storageKey: "image-1",
    createdAt: 1,
  };
  useSessionStore.getState().setAgentStreamState(DAEMON_SENT_SERVER_ID, "agent-1", {
    tail: [{ ...submittedMessage("first-prompt"), messageId: "canonical-1" }],
  });
  showDaemonSentAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", submittedMessage("first-prompt"));
  expect(submissionIds(DAEMON_SENT_SERVER_ID)).toEqual([]);
  updateShownAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", {
    ...submittedMessage("first-prompt"),
    images: [image],
  });
  updateShownAgentMessage(DAEMON_SENT_SERVER_ID, "agent-1", submittedMessage("other-prompt"));
  expect(session().agentStreamTail.get("agent-1")).toEqual([
    expect.objectContaining({
      clientMessageId: "first-prompt",
      messageId: "canonical-1",
      images: [image],
    }),
  ]);
});
