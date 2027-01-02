import { beforeEach, describe, expect, it } from "vitest";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useDraftStore, prepareDraftCreation } from "@/stores/draft-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import {
  captureWorkspaceDraftCleanup,
  handOffDraftContext,
  clearCopiedDraftContext,
  createWorkspaceAgentInBackground,
} from "./background-handoff";

const SERVER_ID = "host-A";
const DRAFT_ID = "draft_1";
const DRAFT_KEY = "new-workspace";
const SCOPE_KEY = "draft:draft_1";

function saveDraft(text: string) {
  useDraftStore
    .getState()
    .saveDraftInput({ draftKey: DRAFT_KEY, draft: { text, attachments: [] } });
}

function draftText(): string | undefined {
  return useDraftStore.getState().drafts[DRAFT_KEY]?.input.text;
}

function captureCleanup() {
  return captureWorkspaceDraftCleanup({
    serverId: SERVER_ID,
    draftId: DRAFT_ID,
    draftKey: DRAFT_KEY,
    clearDraft: (lifecycle) =>
      useDraftStore.getState().clearDraftInput({ draftKey: DRAFT_KEY, lifecycle }),
    draftContextScopeKey: SCOPE_KEY,
  });
}

function run(createAgent: () => Promise<unknown>, clearConsumedDraft = captureCleanup()) {
  return createWorkspaceAgentInBackground({ createAgent, clearConsumedDraft });
}

beforeEach(async () => {
  await useDraftStore.persist.clearStorage();
  useDraftStore.setState({ creationIdByDraftKey: {}, creationVersionByDraftKey: {} });
  useDraftStore
    .getState()
    .ensureDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY, proposedId: DRAFT_ID });
  useWorkspaceDraftSubmissionStore.setState({ pendingByDraftId: {}, setupByDraftId: {} });
  useCreateFlowStore.setState({ pendingByDraftId: {} });
  useWorkspaceAttachmentsStore.setState({ attachmentsByScope: { [SCOPE_KEY]: [] } });
  saveDraft("do the thing");
});

describe("createWorkspaceAgentInBackground", () => {
  it("preserves context added to a newer draft without editing its text", async () => {
    await run(async () => {
      useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
        scopeKey: SCOPE_KEY,
        attachment: {
          kind: "chat_history",
          id: "fork-context",
          attachment: {
            type: "text",
            mimeType: "text/plain",
            contextKind: "chat_history",
            title: "Chat history",
            text: "Preserve this context",
          },
          source: { serverId: "local", agentId: "agent-1" },
        },
      });
      useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
        draftId: DRAFT_ID,
        setup: {
          cwd: "/work/new-repo",
          provider: "codex",
          modeId: null,
          model: null,
          thinkingOptionId: null,
          providerOptions: {},
        },
      });
    });
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
    expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID]?.setup.cwd).toBe(
      "/work/new-repo",
    );
  });

  it("creates one agent and clears the consumed draft setup, attachments and input", async () => {
    let calls = 0;
    useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
      draftId: DRAFT_ID,
      setup: {
        cwd: "/work/repo",
        provider: "claude",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: {},
      },
    });

    await run(async () => {
      calls += 1;
    });

    expect(calls).toBe(1);
    expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId).toEqual({});
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toBeUndefined();
    expect(draftText()).toBe("");
  });

  it("preserves context changed while workspace creation was pending", async () => {
    const clearConsumedDraft = captureCleanup();
    useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
      scopeKey: SCOPE_KEY,
      attachment: {
        kind: "chat_history",
        id: "fork-context",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "Chat history",
          text: "Preserve this context",
        },
        source: { serverId: "local", agentId: "agent-1" },
      },
    });
    await run(async () => undefined, clearConsumedDraft);
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
    expect(draftText()).toBe("do the thing");
  });

  it("leaves no pending submission behind, so no draft tab can create a second agent", async () => {
    await run(async () => undefined);

    expect(useWorkspaceDraftSubmissionStore.getState().pendingByDraftId).toEqual({});
    expect(useCreateFlowStore.getState().pendingByDraftId).toEqual({});
  });

  it("rethrows a failed creation and keeps the prompt for retry", async () => {
    const failure = new Error("daemon exploded");

    await expect(
      run(async () => {
        throw failure;
      }),
    ).rejects.toThrow(failure);

    expect(draftText()).toBe("do the thing");
    expect(
      useDraftStore.getState().getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY }),
    ).toBe(DRAFT_ID);
  });

  it("keeps a newer creation owner even when its draft content has not changed", async () => {
    const cleanup = captureCleanup();
    const store = useDraftStore.getState();
    await store.clearDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY });
    store.ensureDraftCreationId({
      serverId: SERVER_ID,
      draftKey: DRAFT_KEY,
      proposedId: "newer-owner",
    });
    await run(async () => undefined, cleanup);
    expect(draftText()).toBe("do the thing");
    expect(store.getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY })).toBe(
      "newer-owner",
    );
  });

  it("keeps a prompt typed into the shared draft while creation was in flight", async () => {
    await run(async () => {
      saveDraft("a different idea");
    });

    expect(draftText()).toBe("a different idea");
    expect(
      useDraftStore.getState().getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY }),
    ).toBeUndefined();
    expect(
      useDraftStore.getState().ensureDraftCreationId({
        serverId: SERVER_ID,
        draftKey: DRAFT_KEY,
        proposedId: "next-creation",
      }),
    ).toBe("next-creation");
  });
  it("keeps text typed while workspace creation was pending that has not been published yet", async () => {
    const clearConsumedDraft = captureCleanup();
    useDraftStore.getState().stageDraftText({ draftKey: DRAFT_KEY, text: "Keep this newer draft" });

    // Creation completes before the staged text is published after the next paint.
    await clearConsumedDraft();
    useDraftStore.getState().flushDraftText(DRAFT_KEY);

    expect(draftText()).toBe("Keep this newer draft");
    expect(
      useDraftStore.getState().getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY }),
    ).toBeUndefined();
  });

  it("keeps a newer draft written while workspace creation was pending", async () => {
    useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({
      scopeKey: SCOPE_KEY,
      attachment: {
        kind: "chat_history",
        id: "fork-context",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "Chat history",
          text: "Preserve this context",
        },
        source: { serverId: "local", agentId: "agent-1" },
      },
    });
    const clearConsumedDraft = captureCleanup();
    saveDraft("a newer workspace idea");
    await run(async () => undefined, clearConsumedDraft);
    expect(draftText()).toBe("a newer workspace idea");
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[SCOPE_KEY]).toHaveLength(1);
  });
});

it("clears consumed fork setup by its content route ID when the creation identity is fresh", async () => {
  const store = useDraftStore.getState();
  await store.clearDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY });
  const creationId = store.ensureDraftCreationId({
    serverId: SERVER_ID,
    draftKey: DRAFT_KEY,
    proposedId: "fresh-creation",
  });
  useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
    draftId: DRAFT_ID,
    setup: {
      cwd: "/work/fork",
      provider: "codex",
      modeId: null,
      model: null,
      thinkingOptionId: null,
      providerOptions: {},
    },
  });
  const cleanup = captureWorkspaceDraftCleanup({
    serverId: SERVER_ID,
    draftId: creationId,
    sourceDraftId: DRAFT_ID,
    draftKey: DRAFT_KEY,
    draftContextScopeKey: SCOPE_KEY,
    clearDraft: (lifecycle) =>
      useDraftStore.getState().clearDraftInput({ draftKey: DRAFT_KEY, lifecycle }),
  });
  await run(async () => undefined, cleanup);
  expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID]).toBeUndefined();
  expect(store.getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY })).toBeUndefined();
  expect(draftText()).toBe("");
});

it("preserves newer input when an empty submission receives its creation ID after preparation", async () => {
  saveDraft("");
  useDraftStore.setState({ creationIdByDraftKey: {}, creationVersionByDraftKey: {} });
  const cleanup = captureWorkspaceDraftCleanup({
    serverId: SERVER_ID,
    draftKey: DRAFT_KEY,
    draftContextScopeKey: SCOPE_KEY,
    clearDraft: (lifecycle) =>
      useDraftStore.getState().clearDraftInput({ draftKey: DRAFT_KEY, lifecycle }),
  });
  let prepared!: (id: string) => void;
  const preparation = new Promise<string>((resolve) => {
    prepared = resolve;
  });
  const completed = preparation.then(async (id) => {
    useDraftStore
      .getState()
      .ensureDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY, proposedId: id });
    await cleanup(id);
    return null;
  });
  saveDraft("A new prompt entered after remount");
  prepared(DRAFT_ID);
  await completed;
  expect(draftText()).toBe("A new prompt entered after remount");
  expect(
    useDraftStore.getState().getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY }),
  ).toBeUndefined();
});

it("consumes the unchanged empty draft after its prepared identity is bound", async () => {
  saveDraft("");
  useDraftStore.setState({ creationIdByDraftKey: {}, creationVersionByDraftKey: {} });
  let clears = 0;
  const cleanup = captureWorkspaceDraftCleanup({
    serverId: SERVER_ID,
    draftKey: DRAFT_KEY,
    draftContextScopeKey: SCOPE_KEY,
    clearDraft: () => {
      clears += 1;
    },
  });
  useDraftStore
    .getState()
    .ensureDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY, proposedId: DRAFT_ID });
  await cleanup(DRAFT_ID);
  expect(clears).toBe(1);
  expect(
    useDraftStore.getState().getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY }),
  ).toBeUndefined();
});

it("hands submitted fork context to a replacement identity while preserving newer source context", () => {
  const original = {
    kind: "chat_history" as const,
    id: "fork-history",
    source: { serverId: SERVER_ID, agentId: "source-agent" },
    attachment: {
      type: "text" as const,
      mimeType: "text/plain" as const,
      contextKind: "chat_history" as const,
      title: "Fork history",
      text: "Submitted history",
    },
  };
  const newer = { ...original, id: "newer-context" };
  const sourceScopeKey = buildDraftWorkspaceAttachmentScopeKey(DRAFT_ID);
  useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
    scopeKey: sourceScopeKey,
    attachments: [newer],
  });
  handOffDraftContext({ draftId: "replacement", sourceScopeKey, attachments: [original] });
  expect(
    useWorkspaceAttachmentsStore.getState().attachmentsByScope[
      buildDraftWorkspaceAttachmentScopeKey("replacement")
    ],
  ).toEqual([original]);
  expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[sourceScopeKey]).toEqual([
    newer,
  ]);
  handOffDraftContext({ draftId: DRAFT_ID, sourceScopeKey, attachments: [original] });
  expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[sourceScopeKey]).toEqual([
    newer,
  ]);
});

it.each(["unchanged", "text", "context", "setup", "same identity"] as const)(
  "cleans only consumed replacement handoff context when source is %s",
  async (edit) => {
    const sourceScopeKey = buildDraftWorkspaceAttachmentScopeKey(DRAFT_ID);
    const destinationId = edit === "same identity" ? DRAFT_ID : "replacement";
    const context = {
      kind: "chat_history" as const,
      id: "fork-history",
      source: { serverId: SERVER_ID, agentId: "source-agent" },
      attachment: {
        type: "text" as const,
        mimeType: "text/plain" as const,
        contextKind: "chat_history" as const,
        title: "History",
        text: "Submitted history",
      },
    };
    const originalSetup = {
      cwd: "/repo",
      provider: "codex" as const,
      modeId: null,
      model: null,
      thinkingOptionId: null,
      providerOptions: {},
    };
    useWorkspaceAttachmentsStore
      .getState()
      .setWorkspaceAttachments({ scopeKey: sourceScopeKey, attachments: [context] });
    useWorkspaceDraftSubmissionStore
      .getState()
      .setDraftSetup({ draftId: DRAFT_ID, setup: originalSetup });
    await useDraftStore
      .getState()
      .clearDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY });
    useDraftStore.getState().ensureDraftCreationId({
      serverId: SERVER_ID,
      draftKey: DRAFT_KEY,
      proposedId: destinationId,
    });
    let clears = 0;
    const cleanup = captureWorkspaceDraftCleanup({
      serverId: SERVER_ID,
      draftId: destinationId,
      sourceDraftId: DRAFT_ID,
      draftKey: DRAFT_KEY,
      draftContextScopeKey: sourceScopeKey,
      clearDraft: () => {
        clears++;
      },
    });
    if (edit === "text") saveDraft("A newer idea");
    if (edit === "context")
      useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
        scopeKey: sourceScopeKey,
        attachments: [{ ...context, id: "newer-context" }],
      });
    if (edit === "setup")
      useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
        draftId: DRAFT_ID,
        setup: { ...originalSetup, cwd: "/newer-repo" },
      });
    const sourceContext =
      useWorkspaceAttachmentsStore.getState().attachmentsByScope[sourceScopeKey];
    const sourceSetup = useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID];
    handOffDraftContext({ draftId: destinationId, sourceScopeKey, attachments: [context] });
    await cleanup(destinationId, "handoff");
    expect(
      useWorkspaceAttachmentsStore.getState().attachmentsByScope[
        buildDraftWorkspaceAttachmentScopeKey(destinationId)
      ],
    ).toEqual([context]);
    if (edit === "unchanged") {
      expect(
        useWorkspaceAttachmentsStore.getState().attachmentsByScope[sourceScopeKey],
      ).toBeUndefined();
      expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID]).toBeUndefined();
      expect(clears).toBe(1);
    } else {
      expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[sourceScopeKey]).toBe(
        sourceContext,
      );
      expect(useWorkspaceDraftSubmissionStore.getState().setupByDraftId[DRAFT_ID]).toBe(
        sourceSetup,
      );
      expect(clears).toBe(edit === "same identity" ? 1 : 0);
    }
    expect(
      useDraftStore.getState().getDraftCreationId({ serverId: SERVER_ID, draftKey: DRAFT_KEY }),
    ).toBe(destinationId);
  },
);

it.each(["text", "context"] as const)(
  "preserves newer fork %s context after background completion",
  async (edit) => {
    const context = {
      kind: "chat_history" as const,
      id: "original",
      source: { serverId: SERVER_ID, agentId: "source" },
      attachment: {
        type: "text" as const,
        mimeType: "text/plain" as const,
        contextKind: "chat_history" as const,
        text: "Original history",
      },
    };
    const scopeKey = buildDraftWorkspaceAttachmentScopeKey(DRAFT_ID);
    useWorkspaceAttachmentsStore
      .getState()
      .setWorkspaceAttachments({ scopeKey, attachments: [context] });
    const cleanup = captureWorkspaceDraftCleanup({
      serverId: SERVER_ID,
      draftId: DRAFT_ID,
      draftKey: DRAFT_KEY,
      draftContextScopeKey: scopeKey,
      clearDraft: () => {
        throw new Error("Newer draft must be preserved");
      },
    });
    if (edit === "text") saveDraft("Newer fork task");
    if (edit === "context")
      useWorkspaceAttachmentsStore
        .getState()
        .setWorkspaceAttachments({ scopeKey, attachments: [{ ...context, id: "newer" }] });
    const newer = useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey];
    await cleanup();
    clearCopiedDraftContext({ draftId: DRAFT_ID, sourceScopeKey: scopeKey });
    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey]).toBe(newer);
  },
);

it.each([undefined, "handoff"] as const)(
  "a delayed peer cleanup (%s) preserves the successor and its text",
  async (mode) => {
    const identity = { serverId: SERVER_ID, draftKey: DRAFT_KEY };
    await prepareDraftCreation({ ...identity, proposedId: DRAFT_ID });
    const cleanup = captureCleanup();
    const saved = JSON.parse((await AsyncStorage.getItem("paseo-drafts"))!);
    const scope = JSON.stringify([SERVER_ID, DRAFT_KEY]);
    saved.state.creationIdByDraftKey[scope] = "successor-pending";
    saved.state.creationVersionByDraftKey[scope] += 1;
    saved.state.drafts[DRAFT_KEY].input.text = "next task";
    saved.state.drafts[DRAFT_KEY].updatedAt += 1;
    await AsyncStorage.setItem("paseo-drafts", JSON.stringify(saved));
    expect(useDraftStore.getState().getDraftCreationId(identity)).toBe(DRAFT_ID);
    await cleanup(DRAFT_ID, mode);
    expect(useDraftStore.getState().getDraftCreationId(identity)).toBe("successor-pending");
    expect(draftText()).toBe("next task");
    expect(
      await prepareDraftCreation({ ...identity, proposedId: "must-not-start-duplicate" }),
    ).toBe("successor-pending");
  },
);
