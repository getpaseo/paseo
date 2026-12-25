/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import type { AttachmentMetadata } from "@/attachments/types";
import { useDraftStore } from "@/stores/draft-store";
import { markLaunchOutcomeUnknown } from "@/plugins/agent-launch";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { useDraftAgentCreateFlow, type DraftCreateAttempt } from "./create-flow";

vi.mock("@/plugins/agent-launch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/plugins/agent-launch")>()),
  markLaunchOutcomeUnknown: vi.fn(),
}));

const markLaunchOutcomeUnknownMock = vi.mocked(markLaunchOutcomeUnknown);

describe("useDraftAgentCreateFlow", () => {
  beforeEach(() => {
    useCreateFlowStore.setState({ pendingByDraftId: {} });
    useDraftStore.setState({ drafts: {}, createModalDraft: null });
    markLaunchOutcomeUnknownMock.mockReset();
  });

  it("uses persisted launch identity and keeps request-start failures read-only", async () => {
    const metadata = {
      draftId: "draft-launch",
      serverId: "server-1",
      pluginId: "todo",
      projectId: "project-1",
      launchId: "attempt-1",
      documentIncarnationId: "incarnation-1",
      journalKey: "journal-1",
      requestFingerprint: "fingerprint-1",
      labels: { "paseo.plugin.todo": "v1" },
      clientMessageId: "message-stable",
      submissionState: "editable" as const,
    };
    useDraftStore.getState().setAgentLaunchMetadata({
      draftKey: "draft:server-1:draft-launch",
      draft: { text: "edited prompt", attachments: [] },
      metadata,
    });
    markLaunchOutcomeUnknownMock.mockImplementation(async () => {
      useDraftStore.getState().updateAgentLaunchSubmissionState({
        draftId: metadata.draftId,
        submissionState: "outcome_unknown_readonly",
      });
    });
    const createRequest = vi.fn(async () => {
      throw new Error("agent_create_failed");
    });
    const { result } = renderHook(() =>
      useDraftAgentCreateFlow({
        draftId: metadata.draftId,
        getPendingServerId: () => "server-1",
        buildDraftAgent: (attempt) => ({ attempt }),
        createRequest,
        onCreateSuccess: () => undefined,
      }),
    );

    await act(async () => {
      await expect(
        result.current.handleCreateFromInput({ text: "final edit", attachments: [], cwd: "/repo" }),
      ).rejects.toThrow("agent_create_failed");
    });
    expect(createRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: expect.objectContaining({
          clientMessageId: "message-stable",
          labels: metadata.labels,
          text: "final edit",
        }),
      }),
    );
    expect(useCreateFlowStore.getState().pendingByDraftId[metadata.draftId]).toMatchObject({
      lifecycle: "active",
      clientMessageId: "message-stable",
      labels: metadata.labels,
    });
    expect(result.current.isSubmitting).toBe(true);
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
});
