import { afterEach, describe, expect, it } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import {
  buildComposerRetryFingerprint,
  clearComposerRetryIdentity,
  getComposerRetryIdentity,
  isAmbiguousDeliveryError,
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
    expect(isAmbiguousDeliveryError(new Error("agent_request_outcome_unknown"))).toBe(true);
  });

  it("treats definite rejections and pre-send errors as non-ambiguous", () => {
    expect(
      isAmbiguousDeliveryError(
        new DaemonConnectionError("Not connected", "DAEMON_CONNECTION_LOST"),
      ),
    ).toBe(false);
    expect(isAmbiguousDeliveryError(new Error("Requested mock prompt rejection"))).toBe(false);
    expect(isAmbiguousDeliveryError(new Error("Host disconnected"))).toBe(false);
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
});
