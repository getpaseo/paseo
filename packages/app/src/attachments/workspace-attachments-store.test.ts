import { describe, expect, it } from "vitest";
import type { WorkspaceComposerAttachment } from "./types";
import {
  appendWorkspaceAttachment,
  createWorkspaceAttachmentsStore,
  buildDraftWorkspaceAttachmentScopeKey,
  buildWorkspaceAttachmentScopeKey,
  collectWorkspaceAttachmentsForScopes,
  resetWorkspaceAttachmentsStore,
  useWorkspaceAttachmentsStore,
} from "./workspace-attachments-store";

function reviewAttachment(body: string): WorkspaceComposerAttachment {
  return {
    kind: "review",
    reviewDraftKey: `review:${body}`,
    commentCount: 1,
    attachment: {
      type: "review",
      mimeType: "application/paseo-review",
      cwd: "/repo",
      mode: "uncommitted",
      baseRef: null,
      comments: [
        {
          filePath: "src/example.ts",
          side: "new",
          lineNumber: 41,
          body,
          context: {
            hunkHeader: "@@ -40,1 +40,1 @@",
            targetLine: {
              oldLineNumber: null,
              newLineNumber: 41,
              type: "add",
              content: "const value = newValue;",
            },
            lines: [
              {
                oldLineNumber: null,
                newLineNumber: 41,
                type: "add",
                content: "const value = newValue;",
              },
            ],
          },
        },
      ],
    },
  };
}

function contextAttachment(id: string): WorkspaceComposerAttachment {
  return {
    kind: "github.pull_request_comment",
    id,
    title: "Comment · octocat",
    text: "GitHub pull request comment\n\nLooks good.",
    url: `https://github.com/getpaseo/paseo/pull/42#${id}`,
  };
}

function chatHistoryAttachment(id: string, text = "Previous chat."): WorkspaceComposerAttachment {
  return {
    kind: "chat_history",
    id,
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text,
    },
    source: {
      serverId: "local",
      agentId: "agent-1",
    },
  };
}

describe("workspace attachments store", () => {
  it("scopes workspace attachments by server and workspace before cwd fallback", () => {
    expect(
      buildWorkspaceAttachmentScopeKey({
        serverId: " local ",
        workspaceId: " workspace-1 ",
        cwd: "/repo",
      }),
    ).toBe("workspace-attachments:server=local:workspace=workspace-1");

    expect(
      buildWorkspaceAttachmentScopeKey({
        serverId: "local",
        workspaceId: null,
        cwd: "/repo/",
      }),
    ).toBe("workspace-attachments:server=local:cwd=%2Frepo");
  });

  it("scopes draft attachments by draft id", () => {
    expect(buildDraftWorkspaceAttachmentScopeKey("draft-1")).toBe(
      "workspace-attachments:draft=draft-1",
    );
  });

  it("publishes and clears attachments for a workspace scope", () => {
    resetWorkspaceAttachmentsStore();
    const scopeKey = buildWorkspaceAttachmentScopeKey({
      serverId: "local",
      workspaceId: "workspace-1",
      cwd: "/repo",
    });
    const attachment = reviewAttachment("Please simplify this.");

    useWorkspaceAttachmentsStore
      .getState()
      .setWorkspaceAttachments({ scopeKey, attachments: [attachment] });

    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey]).toEqual([
      attachment,
    ]);

    useWorkspaceAttachmentsStore.getState().clearWorkspaceAttachments({ scopeKey });

    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey]).toBeUndefined();
  });

  it("appends unique context attachments without dropping other workspace attachments", () => {
    const review = reviewAttachment("Please simplify this.");
    const context = contextAttachment("comment-1");

    expect(appendWorkspaceAttachment([review], context)).toEqual([review, context]);
  });

  it("dedupes repeated context attachments by provider, source, and id", () => {
    const original = contextAttachment("comment-1");
    const replacement = {
      ...contextAttachment("comment-1"),
      title: "Comment · octocat updated",
      text: "Updated text",
    };

    expect(appendWorkspaceAttachment([original], replacement)).toEqual([replacement]);
  });

  it("dedupes repeated chat history attachments by id", () => {
    const original = chatHistoryAttachment("chat_history:draft-1", "Original chat.");
    const replacement = chatHistoryAttachment("chat_history:draft-1", "Updated chat.");

    expect(appendWorkspaceAttachment([original], replacement)).toEqual([replacement]);
  });

  it("adds a workspace attachment against the current scope state", () => {
    resetWorkspaceAttachmentsStore();
    const scopeKey = buildWorkspaceAttachmentScopeKey({
      serverId: "local",
      workspaceId: "workspace-1",
      cwd: "/repo",
    });
    const review = reviewAttachment("Please simplify this.");
    const context = contextAttachment("comment-1");

    const addWorkspaceAttachment = useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment;
    useWorkspaceAttachmentsStore
      .getState()
      .setWorkspaceAttachments({ scopeKey, attachments: [review] });

    addWorkspaceAttachment({ scopeKey, attachment: context });

    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey]).toEqual([
      review,
      context,
    ]);
  });

  it("collects attachments across requested scopes in scope order", () => {
    const draftScopeKey = buildDraftWorkspaceAttachmentScopeKey("draft-1");
    const workspaceScopeKey = buildWorkspaceAttachmentScopeKey({
      serverId: "local",
      workspaceId: "workspace-1",
      cwd: "/repo",
    });
    const draftContext = chatHistoryAttachment("chat_history:draft-1");
    const workspaceContext = contextAttachment("comment-1");

    expect(
      collectWorkspaceAttachmentsForScopes({
        attachmentsByScope: {
          [workspaceScopeKey]: [workspaceContext],
          [draftScopeKey]: [draftContext],
        },
        scopeKeys: [` ${draftScopeKey} `, "", workspaceScopeKey],
      }),
    ).toEqual([draftContext, workspaceContext]);
  });
});

it("checkpoints submitted draft context before restoring it in a fresh store", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
  const store = createWorkspaceAttachmentsStore(storage);
  await store.hydrate();
  const scopeKey = buildDraftWorkspaceAttachmentScopeKey("submitted-fork");
  const history: WorkspaceComposerAttachment = {
    kind: "chat_history",
    id: "history",
    source: { serverId: "host", agentId: "source" },
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      text: "Original conversation",
    },
  };
  const context = [history, reviewAttachment("Review feedback")];
  store.getState().setWorkspaceAttachments({ scopeKey, attachments: context });
  store
    .getState()
    .setWorkspaceAttachments({ scopeKey: "workspace:transient", attachments: context });
  await store.checkpoint();
  const restored = createWorkspaceAttachmentsStore(storage);
  await restored.hydrate();
  expect(restored.getState().attachmentsByScope).toEqual({ [scopeKey]: context });
  restored.getState().clearWorkspaceAttachments({ scopeKey });
  await restored.checkpoint();
  const completed = createWorkspaceAttachmentsStore(storage);
  await completed.hydrate();
  expect(completed.getState().attachmentsByScope).toEqual({});
});

it("rejects a context checkpoint whose storage write fails", async () => {
  const store = createWorkspaceAttachmentsStore({
    getItem: async () => null,
    setItem: async () => {
      throw new Error("Context storage unavailable");
    },
    removeItem: async () => {},
  });
  await expect(store.checkpoint()).rejects.toThrow("Context storage unavailable");
  await expect(
    store.checkpointDraftContext({
      draftId: "failed-admission",
      attachments: [contextAttachment("failed")],
    }),
  ).rejects.toThrow("Context storage unavailable");
});

it("preserves newer context edits while persisted context is hydrating", async () => {
  const scopeKey = buildDraftWorkspaceAttachmentScopeKey("loading");
  let release!: (value: string) => void;
  const read = new Promise<string>((resolve) => {
    release = resolve;
  });
  let writes = 0;
  const store = createWorkspaceAttachmentsStore({
    getItem: () => read,
    setItem: async () => {
      writes++;
    },
    removeItem: async () => {},
  });
  const hydration = store.hydrate();
  const newer = reviewAttachment("Newer review");
  store.getState().setWorkspaceAttachments({ scopeKey, attachments: [newer] });
  expect(writes).toBe(0);
  release(
    JSON.stringify({
      version: 1,
      state: {
        attachmentsByScope: {
          [scopeKey]: [reviewAttachment("Old review")],
        },
      },
    }),
  );
  await hydration;
  expect(store.getState().attachmentsByScope[scopeKey]).toEqual([newer]);
  await store.checkpoint();
  expect(writes).toBe(1);
});

it("checkpoints submitted workspace context for recovery and removes it when consumed", async () => {
  const values = new Map<string, string>();
  const disk = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
  const store = createWorkspaceAttachmentsStore(disk);
  await store.hydrate();
  const scopeKey = buildWorkspaceAttachmentScopeKey({
    serverId: "host",
    workspaceId: "workspace",
    cwd: "/repo",
  });
  const otherScope = buildWorkspaceAttachmentScopeKey({
    serverId: "other-host",
    workspaceId: "workspace",
    cwd: "/repo",
  });
  const context: WorkspaceComposerAttachment = {
    kind: "github.pull_request_comment",
    id: "comment-1",
    title: "PR comment",
    text: "Preserve the submitted context",
  };
  store.getState().setWorkspaceAttachments({ scopeKey, attachments: [context] });
  store.getState().setWorkspaceAttachments({ scopeKey: otherScope, attachments: [context] });
  const draftScope = buildDraftWorkspaceAttachmentScopeKey("pending-draft");
  const consumed = collectWorkspaceAttachmentsForScopes({
    attachmentsByScope: store.getState().attachmentsByScope,
    scopeKeys: [scopeKey],
  });
  await store.checkpointDraftContext({ draftId: "pending-draft", attachments: consumed });
  expect(
    collectWorkspaceAttachmentsForScopes({
      attachmentsByScope: store.getState().attachmentsByScope,
      scopeKeys: [draftScope, scopeKey],
    }),
  ).toEqual([context]);
  store.getState().clearWorkspaceAttachments({ scopeKey });
  const restored = createWorkspaceAttachmentsStore(disk);
  await restored.hydrate();
  expect(restored.getState().attachmentsByScope).toEqual({ [draftScope]: [context] });
  // Subsequent edits remain durable until this submitted scope is consumed.
  restored
    .getState()
    .addWorkspaceAttachment({ scopeKey: draftScope, attachment: reviewAttachment("New context") });
  await restored.checkpoint();
  const edited = createWorkspaceAttachmentsStore(disk);
  await edited.hydrate();
  expect(edited.getState().attachmentsByScope[draftScope]).toEqual([
    context,
    reviewAttachment("New context"),
  ]);
  edited.getState().clearWorkspaceAttachments({ scopeKey: draftScope });
  await edited.checkpoint();
  const completed = createWorkspaceAttachmentsStore(disk);
  await completed.hydrate();
  expect(completed.getState().attachmentsByScope).toEqual({});
});

it("deduplicates independently restored review context without losing changed content or scope order", () => {
  const review = reviewAttachment("Original comment");
  const restored = JSON.parse(JSON.stringify(review));
  const rebuilt = Object.fromEntries(
    Object.entries(restored).toReversed(),
  ) as WorkspaceComposerAttachment;
  const changed = {
    ...reviewAttachment("Edited comment"),
    reviewDraftKey: "review:Original comment",
  };
  const context = contextAttachment("comment-1");
  const submitted = collectWorkspaceAttachmentsForScopes({
    attachmentsByScope: { draft: [restored], workspace: [rebuilt, changed, context] },
    scopeKeys: ["draft", "workspace"],
  });
  expect(submitted).toEqual([review, changed, context]);
  expect(submitted[0]).toBe(restored);
});

it.each(["delete", "edit"])(
  "uses %s corrections after a failed start while retaining frozen context for uncertain starts",
  async (correction) => {
    const values = new Map<string, string>();
    const disk = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: async (key: string) => {
        values.delete(key);
      },
    };
    const store = createWorkspaceAttachmentsStore(disk);
    await store.hydrate();
    const original = reviewAttachment("Original feedback");
    const edited = reviewAttachment("Corrected feedback");
    const history = chatHistoryAttachment("keep-history");
    const unrelated = reviewAttachment("Review from another source");
    const draftScope = buildDraftWorkspaceAttachmentScopeKey("failed-review");
    const pendingScope = buildDraftWorkspaceAttachmentScopeKey("uncertain-review");
    const workspaceScope = "workspace-live";
    store.getState().setWorkspaceAttachments({ scopeKey: workspaceScope, attachments: [original] });
    await store.checkpointDraftContext({
      draftId: "failed-review",
      attachments: [history, unrelated, original],
      workspaceScopeKey: workspaceScope,
    });
    await store.checkpointDraftContext({ draftId: "uncertain-review", attachments: [original] });
    store
      .getState()
      .allowDraftReviewEdits({ draftId: "failed-review", workspaceScopeKey: workspaceScope });
    await store.checkpoint();
    const restored = createWorkspaceAttachmentsStore(disk);
    await restored.hydrate();
    restored.getState().setWorkspaceAttachments({
      scopeKey: workspaceScope,
      attachments: correction === "delete" ? [] : [edited],
    });
    expect(
      collectWorkspaceAttachmentsForScopes({
        attachmentsByScope: restored.getState().attachmentsByScope,
        scopeKeys: [draftScope, workspaceScope],
      }),
    ).toEqual(correction === "delete" ? [history, unrelated] : [history, unrelated, edited]);
    expect(restored.getState().attachmentsByScope[pendingScope]).toEqual([original]);
    restored.getState().clearWorkspaceAttachments({ scopeKey: workspaceScope });
    expect(restored.getState().attachmentsByScope[draftScope]).toEqual(
      correction === "delete" ? [history, unrelated] : [history, unrelated, edited],
    );
    restored
      .getState()
      .setWorkspaceAttachments({ scopeKey: workspaceScope, attachments: [edited] });
    await restored.checkpointDraftContext({
      draftId: "failed-review",
      attachments: [history, unrelated, edited],
      workspaceScopeKey: workspaceScope,
    });
    restored.getState().setWorkspaceAttachments({ scopeKey: workspaceScope, attachments: [] });
    expect(restored.getState().attachmentsByScope[draftScope]).toEqual([
      history,
      unrelated,
      edited,
    ]);
  },
);

it("keeps review edits frozen until failure is conclusive, then retains the current fallback after Changes closes", async () => {
  const store = createWorkspaceAttachmentsStore({
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  });
  await store.hydrate();
  const scopeKey = "workspace-live";
  const draftScope = buildDraftWorkspaceAttachmentScopeKey("pending-edit");
  const original = reviewAttachment("Original pending review");
  const corrected = reviewAttachment("Edited while pending");
  store.getState().setWorkspaceAttachments({ scopeKey, attachments: [original] });
  await store.checkpointDraftContext({
    draftId: "pending-edit",
    attachments: [original],
    workspaceScopeKey: scopeKey,
  });
  store.getState().setWorkspaceAttachments({ scopeKey, attachments: [corrected] });
  expect(store.getState().attachmentsByScope[draftScope]).toEqual([original]);
  store.getState().allowDraftReviewEdits({ draftId: "pending-edit", workspaceScopeKey: scopeKey });
  expect(store.getState().attachmentsByScope[draftScope]).toEqual([corrected]);
  store.getState().clearWorkspaceAttachments({ scopeKey });
  expect(store.getState().attachmentsByScope[draftScope]).toEqual([corrected]);
});

it("preserves peer recovery context across unrelated writes and concurrent admissions", async () => {
  const values = new Map<string, string>();
  const disk = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
  const first = createWorkspaceAttachmentsStore(disk);
  const peer = createWorkspaceAttachmentsStore(disk);
  await Promise.all([first.hydrate(), peer.hydrate()]);
  const review = reviewAttachment("Submitted feedback");
  const history = chatHistoryAttachment("original-history");
  first.getState().setWorkspaceAttachments({ scopeKey: "live", attachments: [review] });
  await first.checkpointDraftContext({
    draftId: "pending",
    attachments: [history, review],
    workspaceScopeKey: "live",
  });
  peer.getState().setWorkspaceAttachments({
    scopeKey: "unrelated-workspace",
    attachments: [contextAttachment("unrelated")],
  });
  await peer.checkpoint();
  await Promise.all([
    first.checkpointDraftContext({ draftId: "concurrent-first", attachments: [history] }),
    peer.checkpointDraftContext({
      draftId: "concurrent-peer",
      attachments: [contextAttachment("peer")],
    }),
  ]);
  const restored = createWorkspaceAttachmentsStore(disk);
  await restored.hydrate();
  expect(restored.getState().attachmentsByScope).toEqual({
    [buildDraftWorkspaceAttachmentScopeKey("pending")]: [history, review],
    [buildDraftWorkspaceAttachmentScopeKey("concurrent-first")]: [history],
    [buildDraftWorkspaceAttachmentScopeKey("concurrent-peer")]: [contextAttachment("peer")],
  });
  restored.getState().allowDraftReviewEdits({ draftId: "pending", workspaceScopeKey: "live" });
  restored.getState().setWorkspaceAttachments({ scopeKey: "live", attachments: [] });
  expect(
    restored.getState().attachmentsByScope[buildDraftWorkspaceAttachmentScopeKey("pending")],
  ).toEqual([history]);
  await restored.checkpoint();
});

it("does not resurrect consumed peer context or overwrite its review recovery on unrelated writes", async () => {
  const values = new Map<string, string>();
  const disk = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
  const first = createWorkspaceAttachmentsStore(disk);
  const original = reviewAttachment("Original");
  const corrected = reviewAttachment("Corrected");
  first.getState().setWorkspaceAttachments({ scopeKey: "live", attachments: [original] });
  await first.checkpointDraftContext({
    draftId: "consumed",
    attachments: [original],
    workspaceScopeKey: "live",
  });
  await first.checkpointDraftContext({
    draftId: "editable",
    attachments: [original],
    workspaceScopeKey: "live",
  });
  const stale = createWorkspaceAttachmentsStore(disk);
  await stale.hydrate();
  first
    .getState()
    .clearWorkspaceAttachments({ scopeKey: buildDraftWorkspaceAttachmentScopeKey("consumed") });
  first.getState().allowDraftReviewEdits({ draftId: "editable", workspaceScopeKey: "live" });
  first.getState().setWorkspaceAttachments({ scopeKey: "live", attachments: [corrected] });
  await first.checkpoint();
  await stale.checkpointDraftContext({
    draftId: "other",
    attachments: [chatHistoryAttachment("other")],
  });
  const restored = createWorkspaceAttachmentsStore(disk);
  await restored.hydrate();
  expect(
    restored.getState().attachmentsByScope[buildDraftWorkspaceAttachmentScopeKey("consumed")],
  ).toBeUndefined();
  expect(
    restored.getState().reviewRecoveryByDraftScope?.[
      buildDraftWorkspaceAttachmentScopeKey("consumed")
    ],
  ).toBeUndefined();
  expect(
    restored.getState().attachmentsByScope[buildDraftWorkspaceAttachmentScopeKey("editable")],
  ).toEqual([corrected]);
  restored.getState().setWorkspaceAttachments({ scopeKey: "live", attachments: [] });
  expect(
    restored.getState().attachmentsByScope[buildDraftWorkspaceAttachmentScopeKey("editable")],
  ).toBeUndefined();
  await restored.checkpoint();
});

it("restores the admitted route's fork history after a peer consumed it", async () => {
  let saved: string | null = null;
  const disk = {
    getItem: async () => saved,
    setItem: async (_key: string, value: string) => {
      saved = value;
    },
    removeItem: async () => {
      saved = null;
    },
  };
  const source = buildDraftWorkspaceAttachmentScopeKey("fork");
  const replacement = buildDraftWorkspaceAttachmentScopeKey("replacement");
  const history = [chatHistoryAttachment("inherited")];
  const first = createWorkspaceAttachmentsStore(disk);
  await first.checkpointDraftContext({ draftId: "fork", attachments: history });
  const peer = createWorkspaceAttachmentsStore(disk);
  await peer.hydrate();
  first.getState().clearWorkspaceAttachments({ scopeKey: source });
  await first.checkpoint();
  peer.getState().setWorkspaceAttachments({ scopeKey: replacement, attachments: history });
  await peer.checkpoint();
  await peer.checkpoint({ scopeKey: source });
  const restored = createWorkspaceAttachmentsStore(disk);
  await restored.hydrate();
  expect(restored.getState().attachmentsByScope).toEqual({
    [source]: history,
    [replacement]: history,
  });
});
