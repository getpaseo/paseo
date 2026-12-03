import { afterEach, describe, expect, it } from "vitest";
import {
  AgentProviderSwitchError,
  DaemonClientClosedError,
  DaemonConnectionError,
  DaemonRequestError,
  DaemonUnsupportedCapabilityError,
} from "@getpaseo/client/internal/daemon-client";
import { AttachmentUploadError, type PreparedImagePayload } from "@/attachments/service";
import type { ComposerAttachment } from "@/attachments/types";
import {
  buildSubmissionFingerprint,
  clearMessageSubmissionIdentity,
  executeAgentMessageSubmission,
  getMessageSubmissionIdentity,
  isAmbiguousDeliveryError,
  isPreSendRetryError,
  reconcileSubmissionIdentityAfterAttempt,
  resetAllMessageSubmissionIdentities,
  saveMessageSubmissionIdentity,
} from "./identity";

afterEach(() => {
  resetAllMessageSubmissionIdentities();
});

describe("isAmbiguousDeliveryError and isPreSendRetryError", () => {
  it("classifies errors by type and code without relying on message text", () => {
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("any transport message", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("any timeout message", "DAEMON_REQUEST_TIMEOUT", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
    expect(
      isAmbiguousDeliveryError(
        new DaemonRequestError("localized or renamed text", "agent_request_outcome_unknown"),
      ),
    ).toBe(true);
    expect(
      isAmbiguousDeliveryError(
        new AgentProviderSwitchError(
          "renamed switch error",
          undefined,
          "agent_request_outcome_unknown",
        ),
      ),
    ).toBe(true);

    // Plain Errors carrying the string text without the typed class/code are not treated as ambiguous.
    expect(isAmbiguousDeliveryError(new Error("agent_request_outcome_unknown"))).toBe(false);
    expect(isAmbiguousDeliveryError(new Error("Daemon client closed"))).toBe(false);

    expect(
      isPreSendRetryError(new DaemonConnectionError("Not connected", "DAEMON_CONNECTION_LOST")),
    ).toBe(true);
    expect(
      isPreSendRetryError(
        new DaemonConnectionError("Daemon client closed", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(false);
    expect(isPreSendRetryError(new DaemonClientClosedError())).toBe(true);
    expect(isPreSendRetryError(new DaemonUnsupportedCapabilityError("Host update needed"))).toBe(
      true,
    );
    expect(isPreSendRetryError(new AttachmentUploadError("Custom upload rejection"))).toBe(true);
    expect(isPreSendRetryError(new Error("Upload failed."))).toBe(false);
    expect(isPreSendRetryError(new Error("Update the Paseo host to continue"))).toBe(false);
  });
});

describe("buildSubmissionFingerprint", () => {
  it("distinguishes text, attachments, and staged provider switch changes", () => {
    const base = buildSubmissionFingerprint({
      text: "  deploy now  ",
      attachments: [],
    });
    expect(
      buildSubmissionFingerprint({
        text: "deploy now",
        attachments: [],
      }),
    ).toBe(base);

    expect(
      buildSubmissionFingerprint({
        text: "deploy now!",
        attachments: [],
      }),
    ).not.toBe(base);

    const withImage1 = buildSubmissionFingerprint({
      text: "deploy now",
      attachments: [
        {
          kind: "image",
          metadata: {
            id: "img-1",
            mimeType: "image/png",
            storageType: "web-indexeddb",
            storageKey: "img-1",
            createdAt: 1,
          },
        },
      ],
    });
    const withImage2 = buildSubmissionFingerprint({
      text: "deploy now",
      attachments: [
        {
          kind: "image",
          metadata: {
            id: "img-2",
            mimeType: "image/png",
            storageType: "web-indexeddb",
            storageKey: "img-2",
            createdAt: 2,
          },
        },
      ],
    });
    expect(withImage1).not.toBe(base);
    expect(withImage1).not.toBe(withImage2);

    const withSwitchA = buildSubmissionFingerprint({
      text: "deploy now",
      attachments: [],
      stagedProviderSwitch: {
        provider: "codex",
        model: "gpt-5.4",
        modeId: "auto",
        thinkingOptionId: null,
        providerOptions: { a: 1, b: 2 },
      },
    });
    const withSwitchSameSorted = buildSubmissionFingerprint({
      text: "deploy now",
      attachments: [],
      stagedProviderSwitch: {
        provider: "codex",
        model: "gpt-5.4",
        modeId: "auto",
        thinkingOptionId: null,
        providerOptions: { b: 2, a: 1 },
      },
    });
    const withSwitchDifferent = buildSubmissionFingerprint({
      text: "deploy now",
      attachments: [],
      stagedProviderSwitch: {
        provider: "claude",
        model: "sonnet",
        modeId: null,
        thinkingOptionId: null,
        providerOptions: {},
      },
    });
    expect(withSwitchA).toBe(withSwitchSameSorted);
    expect(withSwitchA).not.toBe(base);
    expect(withSwitchA).not.toBe(withSwitchDifferent);
  });
});

describe("message submission identity store", () => {
  it("isolates records per server and agent and clears cleanly", () => {
    saveMessageSubmissionIdentity({
      serverId: "srv-1",
      agentId: "agent-a",
      clientMessageId: "cmsg-1",
      fingerprint: "fp-1",
      draftRevision: 3,
      unknownOutcomeCount: 0,
    });

    expect(getMessageSubmissionIdentity("srv-1", "agent-a")?.clientMessageId).toBe("cmsg-1");
    expect(getMessageSubmissionIdentity("srv-1", "agent-b")).toBeUndefined();
    expect(getMessageSubmissionIdentity("srv-2", "agent-a")).toBeUndefined();

    clearMessageSubmissionIdentity("srv-1", "agent-a");
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toBeUndefined();
  });

  it("retains a matched retry identity across pre-send disconnect failures until a definite outcome resolves it", () => {
    const fingerprint = buildSubmissionFingerprint({
      text: "deploy once",
      attachments: [],
    });
    const preparedImages: PreparedImagePayload = {
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_1",
          fileName: "img.png",
          mimeType: "image/png",
          size: 42,
          path: "/uploads/upload_1/img.png",
          role: "image",
        },
      ],
    };

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new DaemonConnectionError("Lost connection", "DAEMON_CONNECTION_LOST", {
        serverId: "srv-1",
        outcome: "unknown",
      }),
      clientMessageId: "cmsg-ambiguous",
      fingerprint,
      draftRevision: 4,
      preparedImages,
      matchedRetry: false,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")?.clientMessageId).toBe(
      "cmsg-ambiguous",
    );

    for (const preSendError of [
      new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST", {
        serverId: "srv-1",
      }),
      new DaemonConnectionError(
        "Timed out waiting for connection to send message",
        "DAEMON_REQUEST_TIMEOUT",
      ),
      new DaemonClientClosedError(),
      new AttachmentUploadError(),
      new DaemonUnsupportedCapabilityError("Update host"),
    ]) {
      expect(isPreSendRetryError(preSendError)).toBe(true);
      reconcileSubmissionIdentityAfterAttempt({
        serverId: "srv-1",
        agentId: "agent-a",
        shouldUseAgentRetry: true,
        submitBehavior: "clear",
        result: "failed",
        error: preSendError,
        clientMessageId: "cmsg-ambiguous",
        fingerprint,
        draftRevision: 4,
        preparedImages,
        matchedRetry: true,
      });
      expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toEqual({
        serverId: "srv-1",
        agentId: "agent-a",
        clientMessageId: "cmsg-ambiguous",
        fingerprint,
        draftRevision: 4,
        preparedImages,
        unknownOutcomeCount: 0,
      });
    }

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "noop",
      clientMessageId: "cmsg-ambiguous",
      fingerprint,
      draftRevision: 4,
      preparedImages,
      matchedRetry: true,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")?.clientMessageId).toBe(
      "cmsg-ambiguous",
    );

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "submitted",
      clientMessageId: "cmsg-ambiguous",
      fingerprint,
      draftRevision: 5,
      preparedImages,
      matchedRetry: true,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toBeUndefined();
  });

  it("does not save a fresh pre-send failure and clears matched retries on definite host rejection", () => {
    const fingerprint = buildSubmissionFingerprint({
      text: "hello",
      attachments: [],
    });

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"),
      clientMessageId: "cmsg-fresh",
      fingerprint,
      draftRevision: 2,
      matchedRetry: false,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toBeUndefined();

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new DaemonClientClosedError(),
      clientMessageId: "cmsg-fresh-unsubmitted-close",
      fingerprint,
      draftRevision: 2,
      matchedRetry: false,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toBeUndefined();

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new DaemonConnectionError("Daemon client closed", "DAEMON_CONNECTION_LOST", {
        serverId: "srv-1",
        outcome: "unknown",
      }),
      clientMessageId: "cmsg-fresh-submitted-close",
      fingerprint,
      draftRevision: 2,
      matchedRetry: false,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")?.clientMessageId).toBe(
      "cmsg-fresh-submitted-close",
    );
    clearMessageSubmissionIdentity("srv-1", "agent-a");

    saveMessageSubmissionIdentity({
      serverId: "srv-1",
      agentId: "agent-a",
      clientMessageId: "cmsg-matched",
      fingerprint,
      draftRevision: 2,
      unknownOutcomeCount: 0,
    });
    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new DaemonRequestError("Agent not found"),
      clientMessageId: "cmsg-matched",
      fingerprint,
      draftRevision: 2,
      matchedRetry: true,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toBeUndefined();
  });

  it("clears retry identity when a follow-up draft supersedes restoring the failed attempt", () => {
    const fingerprint = buildSubmissionFingerprint({
      text: "hello",
      attachments: [],
    });

    saveMessageSubmissionIdentity({
      serverId: "srv-1",
      agentId: "agent-a",
      clientMessageId: "cmsg-prev",
      fingerprint,
      draftRevision: 2,
      unknownOutcomeCount: 0,
    });

    reconcileSubmissionIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      draftSuperseded: true,
      result: "failed",
      error: new DaemonConnectionError("Lost connection", "DAEMON_CONNECTION_LOST", {
        serverId: "srv-1",
        outcome: "unknown",
      }),
      clientMessageId: "cmsg-prev",
      fingerprint,
      draftRevision: 3,
      matchedRetry: true,
    });
    expect(getMessageSubmissionIdentity("srv-1", "agent-a")).toBeUndefined();
  });
});

describe("executeAgentMessageSubmission", () => {
  function createDraftHarness(initialText: string) {
    let text = initialText;
    let attachments: ComposerAttachment[] = [];
    let revision = 1;
    let error: string | null = null;
    let processing = false;
    return {
      get text() {
        return text;
      },
      get attachments() {
        return attachments;
      },
      get error() {
        return error;
      },
      get processing() {
        return processing;
      },
      editText(next: string) {
        if (next === text) return;
        text = next;
        revision += 1;
      },
      submitWith(
        submitMessage: (input: {
          message: string;
          attachments: ComposerAttachment[];
          clientMessageId?: string;
        }) => Promise<void>,
      ) {
        return executeAgentMessageSubmission({
          serverId: "srv-1",
          agentId: "agent-1",
          shouldUseAgentRetry: true,
          message: text,
          attachments,
          isAgentRunning: false,
          canSubmit: true,
          getDraftRevision: () => revision,
          clearDraft: () => {
            text = "";
            attachments = [];
            revision += 1;
          },
          setUserInput: (next) => {
            if (next !== text) {
              text = next;
              revision += 1;
            }
          },
          setAttachments: (next) => {
            attachments = next;
            revision += 1;
          },
          setSendError: (next) => {
            error = next;
          },
          setIsProcessing: (next) => {
            processing = next;
          },
          queueMessage: async () => {},
          submitMessage: async ({ message, attachments: nextAttachments, retry }) => {
            await submitMessage({
              message,
              attachments: nextAttachments,
              clientMessageId: retry?.clientMessageId,
            });
          },
        });
      },
    };
  }

  it("reuses clientMessageId for an unchanged retry and mints a fresh ID if edited back to the same text", async () => {
    const draft = createDraftHarness("Original prompt");
    const seenIds: string[] = [];
    let attempt = 0;

    await expect(
      draft.submitWith(async ({ clientMessageId }) => {
        seenIds.push(clientMessageId!);
        attempt += 1;
        if (attempt === 1) {
          throw new DaemonConnectionError("Dropped", "DAEMON_CONNECTION_LOST", {
            serverId: "srv-1",
            outcome: "unknown",
          });
        }
      }),
    ).resolves.toBe("failed");

    expect(draft.text).toBe("Original prompt");

    // Unchanged retry reuses the ID and fails pre-send, still keeping it.
    await expect(
      draft.submitWith(async ({ clientMessageId }) => {
        seenIds.push(clientMessageId!);
        throw new DaemonConnectionError("Offline", "DAEMON_CONNECTION_LOST", {
          serverId: "srv-1",
        });
      }),
    ).resolves.toBe("failed");

    expect(seenIds[1]).toBe(seenIds[0]);

    // Editing to another value and back to the exact original text bumps draftRevision and mints a new ID.
    draft.editText("Original prompt edited");
    draft.editText("Original prompt");

    await expect(
      draft.submitWith(async ({ clientMessageId }) => {
        seenIds.push(clientMessageId!);
      }),
    ).resolves.toBe("submitted");

    expect(seenIds[2]).not.toBe(seenIds[0]);
    expect(draft.text).toBe("");
  });

  it("mints a fresh clientMessageId after a repeated agent_request_outcome_unknown so retries can reach an outcome", async () => {
    const draft = createDraftHarness("Turn start timeout prompt");
    const seenIds: string[] = [];
    let attempt = 0;

    // Attempt 1: server times out on turn start -> agent_request_outcome_unknown
    await expect(
      draft.submitWith(async ({ clientMessageId }) => {
        seenIds.push(clientMessageId!);
        attempt += 1;
        throw new DaemonRequestError(
          "agent_request_outcome_unknown",
          "agent_request_outcome_unknown",
        );
      }),
    ).resolves.toBe("failed");

    // Attempt 2: unchanged retry uses the same ID once to check if the late turn settled; still unknown.
    await expect(
      draft.submitWith(async ({ clientMessageId }) => {
        seenIds.push(clientMessageId!);
        attempt += 1;
        throw new DaemonRequestError(
          "agent_request_outcome_unknown",
          "agent_request_outcome_unknown",
        );
      }),
    ).resolves.toBe("failed");
    expect(seenIds[1]).toBe(seenIds[0]);

    // Attempt 3: repeated outcome_unknown cleared the stuck identity, so this unchanged retry mints a fresh ID and succeeds.
    await expect(
      draft.submitWith(async ({ clientMessageId }) => {
        seenIds.push(clientMessageId!);
        attempt += 1;
      }),
    ).resolves.toBe("submitted");
    expect(attempt).toBe(3);
    expect(seenIds[2]).not.toBe(seenIds[0]);
    expect(draft.text).toBe("");
  });
});
