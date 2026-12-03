import { afterEach, describe, expect, it } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { PreparedImagePayload } from "@/attachments/service";
import {
  buildComposerRetryFingerprint,
  clearComposerRetryIdentity,
  getComposerRetryIdentity,
  isAmbiguousDeliveryError,
  isPreSendRetryError,
  reconcileComposerRetryIdentityAfterAttempt,
  resetAllComposerRetryIdentities,
  saveComposerRetryIdentity,
} from "./retry-identity";

afterEach(() => {
  resetAllComposerRetryIdentities();
});

describe("isAmbiguousDeliveryError", () => {
  it("treats submitted disconnect/timeout DaemonConnectionError and outcome_unknown as ambiguous", () => {
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("Lost connection", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("No response after 150000ms", "DAEMON_REQUEST_TIMEOUT", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("Daemon client closed", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
    expect(isAmbiguousDeliveryError(new Error("agent_request_outcome_unknown"))).toBe(true);
  });

  it("treats definite rejections and pre-send errors as non-ambiguous", () => {
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("Not connected", "DAEMON_CONNECTION_LOST"),
      ),
    ).toBe(false);
    expect(isAmbiguousDeliveryError(new Error("Daemon client closed"))).toBe(false);
    expect(isAmbiguousDeliveryError(new Error("Requested mock prompt rejection"))).toBe(false);
    expect(isAmbiguousDeliveryError(new Error("Host disconnected"))).toBe(false);
  });

  it("never classifies an unknown-outcome Daemon client closed error as pre-send", () => {
    expect(
      isPreSendRetryError(
        new DaemonConnectionError("Daemon client closed", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(false);
    expect(isPreSendRetryError(new Error("Daemon client closed"))).toBe(true);
  });
});

describe("buildComposerRetryFingerprint", () => {
  it("distinguishes text, attachments, and staged provider switch changes", () => {
    const base = buildComposerRetryFingerprint({
      text: "  deploy now  ",
      attachments: [],
    });
    expect(
      buildComposerRetryFingerprint({
        text: "deploy now",
        attachments: [],
      }),
    ).toBe(base);

    expect(
      buildComposerRetryFingerprint({
        text: "deploy now!",
        attachments: [],
      }),
    ).not.toBe(base);

    const withImage1 = buildComposerRetryFingerprint({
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
    const withImage2 = buildComposerRetryFingerprint({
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

    const withSwitchA = buildComposerRetryFingerprint({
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
    const withSwitchSameSorted = buildComposerRetryFingerprint({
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
    const withSwitchDifferent = buildComposerRetryFingerprint({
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

describe("composer retry identity store", () => {
  it("isolates records per server and agent and clears cleanly", () => {
    saveComposerRetryIdentity({
      serverId: "srv-1",
      agentId: "agent-a",
      clientMessageId: "cmsg-1",
      fingerprint: "fp-1",
    });

    expect(getComposerRetryIdentity("srv-1", "agent-a")?.clientMessageId).toBe("cmsg-1");
    expect(getComposerRetryIdentity("srv-1", "agent-b")).toBeUndefined();
    expect(getComposerRetryIdentity("srv-2", "agent-a")).toBeUndefined();

    clearComposerRetryIdentity("srv-1", "agent-a");
    expect(getComposerRetryIdentity("srv-1", "agent-a")).toBeUndefined();
  });

  it("retains a matched retry identity across pre-send disconnect failures until a definite outcome resolves it", () => {
    const fingerprint = buildComposerRetryFingerprint({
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

    reconcileComposerRetryIdentityAfterAttempt({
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
      preparedImages,
      matchedRetry: false,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")?.clientMessageId).toBe("cmsg-ambiguous");

    for (const preSendError of [
      new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST", {
        serverId: "srv-1",
      }),
      new DaemonConnectionError(
        "Timed out waiting for connection to send message",
        "DAEMON_REQUEST_TIMEOUT",
      ),
      new Error("Daemon client closed"),
    ]) {
      expect(isPreSendRetryError(preSendError)).toBe(true);
      reconcileComposerRetryIdentityAfterAttempt({
        serverId: "srv-1",
        agentId: "agent-a",
        shouldUseAgentRetry: true,
        submitBehavior: "clear",
        result: "failed",
        error: preSendError,
        clientMessageId: "cmsg-ambiguous",
        fingerprint,
        preparedImages,
        matchedRetry: true,
      });
      expect(getComposerRetryIdentity("srv-1", "agent-a")).toEqual({
        serverId: "srv-1",
        agentId: "agent-a",
        clientMessageId: "cmsg-ambiguous",
        fingerprint,
        preparedImages,
      });
    }

    reconcileComposerRetryIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "noop",
      clientMessageId: "cmsg-ambiguous",
      fingerprint,
      preparedImages,
      matchedRetry: true,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")?.clientMessageId).toBe("cmsg-ambiguous");

    reconcileComposerRetryIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "submitted",
      clientMessageId: "cmsg-ambiguous",
      fingerprint,
      preparedImages,
      matchedRetry: true,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")).toBeUndefined();
  });

  it("does not save a fresh pre-send failure and clears matched retries on definite host rejection", () => {
    const fingerprint = buildComposerRetryFingerprint({
      text: "hello",
      attachments: [],
    });

    reconcileComposerRetryIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"),
      clientMessageId: "cmsg-fresh",
      fingerprint,
      matchedRetry: false,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")).toBeUndefined();

    reconcileComposerRetryIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new Error("Daemon client closed"),
      clientMessageId: "cmsg-fresh-unsubmitted-close",
      fingerprint,
      matchedRetry: false,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")).toBeUndefined();

    reconcileComposerRetryIdentityAfterAttempt({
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
      matchedRetry: false,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")?.clientMessageId).toBe(
      "cmsg-fresh-submitted-close",
    );
    clearComposerRetryIdentity("srv-1", "agent-a");

    saveComposerRetryIdentity({
      serverId: "srv-1",
      agentId: "agent-a",
      clientMessageId: "cmsg-matched",
      fingerprint,
    });
    reconcileComposerRetryIdentityAfterAttempt({
      serverId: "srv-1",
      agentId: "agent-a",
      shouldUseAgentRetry: true,
      submitBehavior: "clear",
      result: "failed",
      error: new Error("Agent not found"),
      clientMessageId: "cmsg-matched",
      fingerprint,
      matchedRetry: true,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")).toBeUndefined();
  });

  it("clears retry identity when a follow-up draft supersedes restoring the failed attempt", () => {
    const fingerprint = buildComposerRetryFingerprint({
      text: "hello",
      attachments: [],
    });

    saveComposerRetryIdentity({
      serverId: "srv-1",
      agentId: "agent-a",
      clientMessageId: "cmsg-prev",
      fingerprint,
    });

    reconcileComposerRetryIdentityAfterAttempt({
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
      matchedRetry: true,
    });
    expect(getComposerRetryIdentity("srv-1", "agent-a")).toBeUndefined();
  });
});
