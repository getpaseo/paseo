/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import type { AttachmentMetadata } from "@/attachments/types";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { SubmitErrorShownByCaller } from "@/composer/submit";
import { useDraftAgentCreateFlow, type DraftCreateAttempt } from "./create-flow";

describe("useDraftAgentCreateFlow", () => {
  beforeEach(() => {
    useCreateFlowStore.setState({ pendingByDraftId: {} });
  });

  it("renders a prepared new-workspace submission before continuing it", async () => {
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
    const attempt: DraftCreateAttempt = {
      clientMessageId: "msg-prepared",
      text: "build this",
      timestamp: new Date("2026-05-25T00:00:00.000Z"),
      images: [image],
      attachments: [attachment],
    };
    const createRequest = vi.fn(
      async (ctx: {
        attempt: DraftCreateAttempt;
        text: string;
        images?: AttachmentMetadata[];
        attachments?: AgentAttachment[];
        cwd: string;
      }) => ({
        agentId: "agent-1",
        result: { id: "agent-1", ctx },
      }),
    );
    const onCreateSuccess = vi.fn();

    const { result } = renderHook(() =>
      useDraftAgentCreateFlow({
        draftId: "draft-1",
        getPendingServerId: () => "server-1",
        initialAttempt: attempt,
        buildDraftAgent: (currentAttempt) => ({ currentAttempt }),
        createRequest,
        onCreateSuccess,
      }),
    );

    expect(result.current.isSubmitting).toBe(true);
    expect(result.current.draftAgent).toEqual({ currentAttempt: attempt });
    expect(createRequest).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.continueCreateFromAttempt({ attempt, cwd: "/repo" });
    });

    expect(createRequest).toHaveBeenCalledTimes(1);
    expect(createRequest).toHaveBeenCalledWith({
      attempt,
      text: "build this",
      images: [image],
      attachments: [attachment],
      cwd: "/repo",
    });
    expect(onCreateSuccess).toHaveBeenCalledTimes(1);
  });

  it("keeps the submitted preview when the pending provider selection disappears", () => {
    const attempt: DraftCreateAttempt = {
      clientMessageId: "msg-provider-handoff",
      text: "build this",
      timestamp: new Date("2026-05-25T00:00:00.000Z"),
    };
    const { result, rerender } = renderHook(
      ({ provider }: { provider: string | null }) =>
        useDraftAgentCreateFlow({
          draftId: "draft-handoff",
          getPendingServerId: () => "server-1",
          initialAttempt: attempt,
          buildDraftAgent: () => {
            if (!provider) throw new Error("Select a model");
            return { provider, model: "selected-model" };
          },
          createRequest: async () => ({ agentId: "agent-1", result: { id: "agent-1" } }),
          onCreateSuccess: () => undefined,
        }),
      { initialProps: { provider: "codex" } as { provider: string | null } },
    );
    expect(result.current.draftAgent).toEqual({ provider: "codex", model: "selected-model" });
    rerender({ provider: null });
    expect(result.current.isSubmitting).toBe(true);
    expect(result.current.draftAgent).toEqual({ provider: "codex", model: "selected-model" });
  });

  it("shows an invalid prepared selection as a form error instead of throwing in render", () => {
    const createRequest = vi.fn(async () => ({ agentId: "agent-1", result: { id: "agent-1" } }));
    const { result } = renderHook(() =>
      useDraftAgentCreateFlow({
        draftId: "draft-invalid",
        getPendingServerId: () => "server-1",
        initialAttempt: {
          clientMessageId: "msg-invalid",
          text: "build this",
          timestamp: new Date(0),
        },
        buildDraftAgent: () => {
          throw new Error("Select a model");
        },
        createRequest,
        onCreateSuccess: () => undefined,
      }),
    );
    expect(result.current.isSubmitting).toBe(false);
    expect(result.current.draftAgent).toBeNull();
    expect(result.current.formErrorMessage).toBe("Select a model");
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("keeps a manual submission stable and lets a failed request retry with a new selection", async () => {
    let failRequest!: (error: Error) => void;
    const request = new Promise<never>((_resolve, reject) => {
      failRequest = reject;
    });
    let requestCount = 0;
    const { result, rerender } = renderHook(
      ({ provider }: { provider: string | null }) =>
        useDraftAgentCreateFlow({
          draftId: "draft-manual",
          getPendingServerId: () => "server-1",
          buildDraftAgent: () => {
            if (!provider) throw new Error("Select a model");
            return { provider };
          },
          createRequest: async () => {
            requestCount++;
            if (requestCount === 1) return await request;
            return { agentId: "agent-1", result: { id: "agent-1" } };
          },
          onCreateSuccess: () => undefined,
        }),
      { initialProps: { provider: "codex" } as { provider: string | null } },
    );
    let submission!: Promise<unknown>;
    const captureError = (error: unknown) => error;
    await act(async () => {
      submission = result.current
        .handleCreateFromInput({ text: "build this", attachments: [], cwd: "/repo" })
        .catch(captureError);
    });
    rerender({ provider: null });
    expect(result.current.draftAgent).toEqual({ provider: "codex" });
    await act(async () => {
      failRequest(new Error("Provider unavailable"));
      await submission;
    });
    expect(result.current.isSubmitting).toBe(false);
    expect(result.current.draftAgent).toBeNull();
    expect(result.current.formErrorMessage).toBe("Provider unavailable");
    rerender({ provider: "claude" });
    await act(async () => {
      await result.current.handleCreateFromInput({
        text: "try again",
        attachments: [],
        cwd: "/repo",
      });
    });
    expect(result.current.draftAgent).toEqual({ provider: "claude" });
    expect(result.current.formErrorMessage).toBe("");
    expect(requestCount).toBe(2);
  });

  it("dismisses a failure that reached a tab remounted during the create", async () => {
    let failRequest!: (error: Error) => void;
    const createRequest = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          failRequest = reject;
        }),
    );
    const renderFlow = (initialAttempt?: DraftCreateAttempt) =>
      renderHook(() =>
        useDraftAgentCreateFlow({
          draftId: "draft-dismiss",
          getPendingServerId: () => "server-1",
          initialAttempt,
          buildDraftAgent: () => ({}),
          createRequest,
          onCreateSuccess: () => undefined,
        }),
      );
    const submit = async (flow: ReturnType<typeof renderFlow>, text: string) => {
      let rejection!: Promise<unknown>;
      await act(async () => {
        rejection = flow.result.current
          .handleCreateFromInput({ text, attachments: [], cwd: "/repo" })
          .catch(String);
      });
      return { rejection };
    };

    const first = renderFlow();
    const original = await submit(first, "build this");
    first.unmount();
    const remounted = renderFlow({
      clientMessageId: "draft-dismiss:initial-message",
      text: "build this",
      timestamp: new Date(0),
    });
    expect(remounted.result.current.isSubmitting).toBe(true);
    await act(async () => {
      failRequest(new Error("Provider unavailable"));
      await original.rejection;
    });
    expect(remounted.result.current.formErrorMessage).toBe("Provider unavailable");

    act(() => remounted.result.current.dismissFormError());
    expect(remounted.result.current.formErrorMessage).toBe("");
    expect(remounted.result.current.isSubmitting).toBe(false);

    const retry = await submit(remounted, "try again");
    expect(createRequest).toHaveBeenCalledTimes(2);
    await act(async () => {
      failRequest(new Error("Provider still unavailable"));
      await retry.rejection;
    });
    expect(remounted.result.current.formErrorMessage).toBe("Provider still unavailable");

    await submit(remounted, "");
    expect(remounted.result.current.formErrorMessage).toBe("Initial prompt is required");
  });

  it("allows retrying an empty prompt when the draft still has context attachments", async () => {
    const attachment = {
      kind: "chat_history",
      id: "chat-history-1",
      attachment: {
        type: "text",
        mimeType: "text/plain",
        contextKind: "chat_history",
        title: "Chat history",
        text: "Previous conversation",
      },
      source: {
        serverId: "server-1",
        agentId: "agent-source",
      },
    } as const;
    const createRequest = vi.fn(async () => ({
      agentId: "agent-1",
      result: { id: "agent-1" },
    }));
    const onCreateSuccess = vi.fn();
    const validateBeforeSubmit = vi.fn(() => null);

    const { result } = renderHook(() =>
      useDraftAgentCreateFlow({
        draftId: "draft-1",
        getPendingServerId: () => "server-1",
        buildDraftAgent: (currentAttempt) => ({ currentAttempt }),
        createRequest,
        onCreateSuccess,
        validateBeforeSubmit,
      }),
    );

    await act(async () => {
      await result.current.handleCreateFromInput({
        text: "   ",
        attachments: [attachment],
        cwd: "/repo",
      });
    });

    expect(validateBeforeSubmit).toHaveBeenCalledWith({
      text: "",
      attachments: [attachment],
      cwd: "/repo",
    });
    expect(createRequest).toHaveBeenCalledWith({
      attempt: expect.objectContaining({
        text: "",
        attachments: [attachment.attachment],
      }),
      text: "",
      attachments: [attachment.attachment],
      cwd: "/repo",
    });
    expect(onCreateSuccess).toHaveBeenCalledTimes(1);
  });

  it("clears a validation error once the blocking condition resolves without resurrecting on a later disconnect", async () => {
    const createRequest = vi.fn(async () => ({
      agentId: "agent-1",
      result: { id: "agent-1" },
    }));
    const { result, rerender } = renderHook(
      ({ isConnected, isModelLoading }: { isConnected: boolean; isModelLoading: boolean }) =>
        useDraftAgentCreateFlow({
          draftId: "draft-disconnected",
          getPendingServerId: () => "server-1",
          buildDraftAgent: (attempt) => ({ attempt }),
          createRequest,
          onCreateSuccess: () => undefined,
          validateBeforeSubmit: () => {
            if (!isConnected) {
              return { code: "host_disconnected", message: "Host is not connected" };
            }
            if (isModelLoading) {
              return {
                code: "model_defaults_loading",
                message: "Model defaults are still loading",
              };
            }
            return null;
          },
        }),
      { initialProps: { isConnected: false, isModelLoading: false } },
    );

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.handleCreateFromInput({
          text: "hello",
          attachments: [],
          cwd: "/repo",
        });
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBeInstanceOf(SubmitErrorShownByCaller);
    expect(result.current.formErrorMessage).toBe("Host is not connected");
    expect(createRequest).not.toHaveBeenCalled();

    // Reconnecting clears the stale connection error immediately instead of morphing into
    // an intermediate loading validation error.
    rerender({ isConnected: true, isModelLoading: true });
    expect(result.current.formErrorMessage).toBe("");

    // Disconnecting again later does not resurrect the already-resolved error.
    rerender({ isConnected: false, isModelLoading: false });
    expect(result.current.formErrorMessage).toBe("");
  });

  it("lets the user dismiss a validation error while still offline and shows it again on retry", async () => {
    const { result } = renderHook(() =>
      useDraftAgentCreateFlow({
        draftId: "draft-dismiss-validation",
        getPendingServerId: () => "server-1",
        buildDraftAgent: (attempt) => ({ attempt }),
        createRequest: async () => ({ agentId: "agent-1", result: { id: "agent-1" } }),
        onCreateSuccess: () => undefined,
        validateBeforeSubmit: () => ({
          code: "host_disconnected",
          message: "Host is not connected",
        }),
      }),
    );

    await act(async () => {
      await expect(
        result.current.handleCreateFromInput({ text: "hello", attachments: [], cwd: "/repo" }),
      ).rejects.toBeInstanceOf(SubmitErrorShownByCaller);
    });
    expect(result.current.formErrorMessage).toBe("Host is not connected");

    act(() => result.current.dismissFormError());
    expect(result.current.formErrorMessage).toBe("");

    await act(async () => {
      await expect(
        result.current.handleCreateFromInput({ text: "hello", attachments: [], cwd: "/repo" }),
      ).rejects.toBeInstanceOf(SubmitErrorShownByCaller);
    });
    expect(result.current.formErrorMessage).toBe("Host is not connected");
  });

  it("matches validation blockers by code rather than translated message text", async () => {
    const { result, rerender } = renderHook(
      ({ isConnected, message }: { isConnected: boolean; message: string }) =>
        useDraftAgentCreateFlow({
          draftId: "draft-i18n-validation",
          getPendingServerId: () => "server-1",
          buildDraftAgent: (attempt) => ({ attempt }),
          createRequest: async () => ({ agentId: "agent-1", result: { id: "agent-1" } }),
          onCreateSuccess: () => undefined,
          validateBeforeSubmit: () => (isConnected ? null : { code: "host_disconnected", message }),
        }),
      { initialProps: { isConnected: false, message: "Host is not connected" } },
    );

    await act(async () => {
      await expect(
        result.current.handleCreateFromInput({ text: "hello", attachments: [], cwd: "/repo" }),
      ).rejects.toBeInstanceOf(SubmitErrorShownByCaller);
    });
    expect(result.current.formErrorMessage).toBe("Host is not connected");

    rerender({ isConnected: false, message: "主机未连接" });
    expect(result.current.formErrorMessage).toBe("主机未连接");

    rerender({ isConnected: true, message: "主机未连接" });
    expect(result.current.formErrorMessage).toBe("");
  });

  it("keeps unrelated create-request errors visible across host disconnect and reconnect", async () => {
    const { result, rerender } = renderHook(
      ({ isConnected }: { isConnected: boolean }) =>
        useDraftAgentCreateFlow({
          draftId: "draft-provider-error",
          getPendingServerId: () => "server-1",
          buildDraftAgent: (attempt) => ({ attempt }),
          createRequest: async () => {
            throw new Error("Permission denied");
          },
          onCreateSuccess: () => undefined,
          validateBeforeSubmit: () =>
            isConnected ? null : { code: "host_disconnected", message: "Host is not connected" },
        }),
      { initialProps: { isConnected: true } },
    );

    await act(async () => {
      await expect(
        result.current.handleCreateFromInput({ text: "hello", attachments: [], cwd: "/repo" }),
      ).rejects.toBeInstanceOf(SubmitErrorShownByCaller);
    });
    expect(result.current.formErrorMessage).toBe("Permission denied");

    rerender({ isConnected: false });
    rerender({ isConnected: true });
    expect(result.current.formErrorMessage).toBe("Permission denied");
  });

  it("surfaces a double-submit guard error to the composer instead of marking it caller-shown", async () => {
    let resolveRequest!: (value: { agentId: string; result: { id: string } }) => void;
    const { result } = renderHook(() =>
      useDraftAgentCreateFlow({
        draftId: "draft-double-submit",
        getPendingServerId: () => "server-1",
        buildDraftAgent: (attempt) => ({ attempt }),
        createRequest: () =>
          new Promise<{ agentId: string; result: { id: string } }>((resolve) => {
            resolveRequest = resolve;
          }),
        onCreateSuccess: () => undefined,
      }),
    );

    let firstSubmit!: Promise<void>;
    await act(async () => {
      firstSubmit = result.current.handleCreateFromInput({
        text: "first",
        attachments: [],
        cwd: "/repo",
      });
    });
    expect(result.current.isSubmitting).toBe(true);

    let secondError: unknown;
    await act(async () => {
      try {
        await result.current.handleCreateFromInput({
          text: "second",
          attachments: [],
          cwd: "/repo",
        });
      } catch (error) {
        secondError = error;
      }
    });
    expect(secondError).toBeInstanceOf(Error);
    expect(secondError).not.toBeInstanceOf(SubmitErrorShownByCaller);
    expect(result.current.formErrorMessage).toBe("");

    await act(async () => {
      resolveRequest({ agentId: "agent-1", result: { id: "agent-1" } });
      await firstSubmit;
    });
  });
});
