import { describe, expect, it } from "vitest";
import {
  applyClearDraftRecord,
  CanonicalDraftInputSchema,
  collectReferencedAttachmentIdsFromState,
  DRAFT_STORE_VERSION,
  DraftStoreStateSchema,
  editDraftRecordText,
  FINALIZED_DRAFT_TTL_MS,
  isAttachmentMetadata,
  isCanonicalDraftInput,
  isCanonicalDraftRecord,
  isUserComposerAttachment,
  mergeDraftStoreStates,
  parseDraftStoreState,
  parsePersistedDraftEnvelope,
  pruneFinalizedDraftRecords,
  toDraftInputIfReady,
  UserComposerAttachmentSchema,
  type DraftRecord,
  type DraftStoreState,
} from "./state";

describe("draft-store lifecycle", () => {
  it("edits text without invalidating attachment subscribers", () => {
    const draft: DraftRecord = {
      input: {
        text: "hello",
        attachments: [
          { kind: "workspace_file", path: "README.md", selection: { kind: "whole_file" } },
        ],
      },
      lifecycle: "active",
      updatedAt: 1,
      version: 1,
    };
    const edited = editDraftRecordText(draft, "hello\n", 2);
    expect(edited.input.text).toBe("hello\n");
    expect(edited.input.attachments).toBe(draft.input.attachments);
    expect(edited.version).toBe(2);
    expect(editDraftRecordText(edited, "hello\n", 3)).toBe(edited);
    expect(editDraftRecordText(edited, "", 3).lifecycle).toBe("active");
    expect(editDraftRecordText(undefined, "", 3).lifecycle).toBe("abandoned");
  });
  it("keeps the version when a cleared draft publishes empty text again", () => {
    const cleared = editDraftRecordText(undefined, "", 1);
    expect(editDraftRecordText(cleared, "", 2)).toBe(cleared);
    expect(editDraftRecordText(cleared, "follow-up", 2).version).toBe(cleared.version + 1);
  });

  it("prunes finalized tombstones after TTL", () => {
    const nowMs = 1_000_000;
    const drafts = {
      oldSent: {
        input: { text: "", attachments: [] },
        lifecycle: "sent" as const,
        updatedAt: 0,
        version: 2,
      },
      recentAbandoned: {
        input: { text: "", attachments: [] },
        lifecycle: "abandoned" as const,
        updatedAt: nowMs + 2 * 60 * 1000,
        version: 2,
      },
      active: {
        input: { text: "a", attachments: [] },
        lifecycle: "active" as const,
        updatedAt: 0,
        version: 1,
      },
    };

    const pruned = pruneFinalizedDraftRecords({
      drafts,
      nowMs: nowMs + 6 * 60 * 1000,
    });

    expect(pruned.oldSent).toBeUndefined();
    expect(pruned.recentAbandoned).toBeDefined();
    expect(pruned.active).toBeDefined();
  });

  it("normalizes clear-with-lifecycle into a tombstone without attachments", () => {
    const cleared = applyClearDraftRecord({
      record: {
        input: {
          text: "hello",
          attachments: [
            {
              kind: "image",
              metadata: {
                id: "att-1",
                mimeType: "image/jpeg",
                storageType: "web-indexeddb",
                storageKey: "att-1",
                createdAt: 1,
              },
            },
          ],
        },
        lifecycle: "active",
        updatedAt: 1,
        version: 1,
      },
      lifecycle: "sent",
      nowMs: 2,
    });

    expect(cleared).toEqual({
      input: { text: "", attachments: [] },
      lifecycle: "sent",
      updatedAt: 2,
      version: 2,
    });
  });

  it("merges drafts from another window without clobbering local drafts and honors newer tombstones", () => {
    const imgA = {
      kind: "image" as const,
      metadata: {
        id: "att_window_a",
        mimeType: "image/png",
        storageType: "desktop-file" as const,
        storageKey: "/tmp/att_window_a.png",
        createdAt: 1,
      },
    };
    const imgB = {
      kind: "image" as const,
      metadata: {
        id: "att_window_b",
        mimeType: "image/png",
        storageType: "desktop-file" as const,
        storageKey: "/tmp/att_window_b.png",
        createdAt: 2,
      },
    };
    const local: DraftStoreState = {
      drafts: {
        agentA: {
          input: { text: "from A", attachments: [imgA] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
        agentShared: {
          input: { text: "old draft", attachments: [imgA] },
          lifecycle: "active",
          updatedAt: 50,
          version: 1,
        },
      },
      createModalDraft: null,
    };
    const incoming: DraftStoreState = {
      drafts: {
        agentB: {
          input: { text: "from B", attachments: [imgB] },
          lifecycle: "active",
          updatedAt: 120,
          version: 1,
        },
        agentShared: {
          input: { text: "", attachments: [] },
          lifecycle: "sent",
          updatedAt: 200,
          version: 2,
        },
      },
      createModalDraft: null,
    };

    const merged = mergeDraftStoreStates(local, incoming);
    expect(merged.drafts.agentA).toBe(local.drafts.agentA);
    expect(merged.drafts.agentB).toBe(incoming.drafts.agentB);
    expect(merged.drafts.agentShared).toBe(incoming.drafts.agentShared);
    // Re-merging identical or older state is a referential no-op.
    expect(mergeDraftStoreStates(merged, incoming)).toBe(merged);
    expect(mergeDraftStoreStates(merged, local)).toBe(merged);
  });
});

describe("draft-store normalization", () => {
  it("preserves plugin resources when hydrating a draft", () => {
    const attachment = {
      kind: "plugin_resource" as const,
      pluginId: "linear",
      sourceId: "issues",
      sourceTitle: "Linear issue",
      sourceIcon: "CircleDot",
      item: {
        id: "issue-uuid",
        identifier: "ENG-123",
        title: "Plugin attachments",
        subtitle: "In progress",
        url: "https://linear.app/acme/issue/ENG-123/plugin-attachments",
        text: "Linear issue ENG-123: Plugin attachments",
        resourceType: "issue",
      },
    };

    expect(
      toDraftInputIfReady({
        input: { text: "Implement this", attachments: [attachment] },
        lifecycle: "active",
        updatedAt: 1,
        version: 1,
      }),
    ).toEqual({ text: "Implement this", attachments: [attachment] });
  });

  it("preserves uploaded file attachments when hydrating a draft", () => {
    const attachment = {
      kind: "file" as const,
      attachment: {
        type: "uploaded_file" as const,
        id: "file-1",
        fileName: "context.json",
        mimeType: "application/json",
        size: 42,
        path: "/tmp/context.json",
      },
    };

    expect(
      toDraftInputIfReady({
        input: { text: "Review this", attachments: [attachment] },
        lifecycle: "active",
        updatedAt: 1,
        version: 1,
      }),
    ).toEqual({ text: "Review this", attachments: [attachment] });
  });

  it("preserves attachments restored from a queued message when hydrating a draft", () => {
    const attachment = {
      kind: "agent_attachment" as const,
      attachment: {
        type: "uploaded_file" as const,
        id: "upload-1",
        fileName: "photo.png",
        mimeType: "image/png",
        size: 42,
        path: "/tmp/photo.png",
        role: "image" as const,
      },
    };

    expect(
      toDraftInputIfReady({
        input: { text: "Look at this", attachments: [attachment] },
        lifecycle: "active",
        updatedAt: 1,
        version: 1,
      }),
    ).toEqual({ text: "Look at this", attachments: [attachment] });
  });

  it("preserves workspace file selections when hydrating a draft", () => {
    const attachment = {
      kind: "workspace_file" as const,
      path: "src/app.ts",
      selection: { kind: "line_range" as const, startLine: 12, endLine: 24 },
    };

    expect(
      toDraftInputIfReady({
        input: { text: "Review this", attachments: [attachment] },
        lifecycle: "active",
        updatedAt: 1,
        version: 1,
      }),
    ).toEqual({ text: "Review this", attachments: [attachment] });
  });

  it("preserves New Workspace picker ownership when hydrating a draft", () => {
    const pickerAttachment = {
      kind: "github_pr" as const,
      owner: "new-workspace-picker" as const,
      item: {
        kind: "change_request" as const,
        number: 202,
        title: "Persist picker ownership",
        url: "https://example.com/pull/202",
        state: "open" as const,
        body: null,
        labels: [],
        baseRefName: "main",
        headRefName: "feature/picker-ownership",
      },
    };

    expect(
      toDraftInputIfReady({
        input: { text: "Keep this prompt", attachments: [pickerAttachment] },
        lifecycle: "active",
        updatedAt: 1,
        version: 1,
      }),
    ).toEqual({
      text: "Keep this prompt",
      attachments: [pickerAttachment],
    });
  });
});

describe("draft-store fast validation and caching", () => {
  it("matches CanonicalDraftInputSchema across valid and invalid edge cases", () => {
    const validImage = {
      kind: "image" as const,
      metadata: {
        id: "img-1",
        mimeType: "image/png",
        storageType: "desktop-file" as const,
        storageKey: "/tmp/img-1.png",
        fileName: null,
        byteSize: 42,
        createdAt: 100,
      },
    };
    const cases: unknown[] = [
      { text: "", attachments: [] },
      { text: "hi", attachments: [], cwd: "/repo" },
      { text: "hi", attachments: [], cwd: undefined },
      { text: "img", attachments: [validImage] },
      { text: "extra", attachments: [], unknownField: true },
      { text: 123, attachments: [] },
      { text: "legacy", images: [{ uri: "file:///a.png" }] },
      {
        text: "bad-image",
        attachments: [
          { kind: "image", metadata: { ...validImage.metadata, createdAt: Number.NaN } },
        ],
      },
      {
        text: "bad-line-range",
        attachments: [
          {
            kind: "workspace_file",
            path: "a.ts",
            selection: { kind: "line_range", startLine: 0, endLine: 2 },
          },
        ],
      },
      {
        text: "bad-file-size",
        attachments: [
          {
            kind: "file",
            attachment: {
              type: "uploaded_file",
              id: "f1",
              fileName: "a.txt",
              mimeType: "text/plain",
              size: -1,
              path: "/tmp/a.txt",
            },
          },
        ],
      },
      null,
      [],
    ];

    for (const candidate of cases) {
      expect(isCanonicalDraftInput(candidate)).toBe(
        CanonicalDraftInputSchema.safeParse(candidate).success,
      );
    }

    expect(isAttachmentMetadata(validImage.metadata)).toBe(true);
    expect(isAttachmentMetadata({ ...validImage.metadata, extra: 1 })).toBe(false);
    expect(isUserComposerAttachment(validImage)).toBe(true);
    expect(isUserComposerAttachment({ kind: "unknown" })).toBe(false);
    expect(
      isCanonicalDraftRecord({
        input: { text: "ok", attachments: [] },
        lifecycle: "active",
        updatedAt: 10,
        version: 1,
      }),
    ).toBe(true);
    expect(
      isCanonicalDraftRecord({
        input: { text: "ok", attachments: [] },
        lifecycle: "active",
        updatedAt: 10,
        version: 0,
      }),
    ).toBe(false);
  });

  it("collects referenced image IDs from active drafts and modal draft, ignoring finalized and invalid records", () => {
    const img1 = {
      kind: "image" as const,
      metadata: {
        id: "img-active",
        mimeType: "image/png",
        storageType: "desktop-file" as const,
        storageKey: "/tmp/img-active.png",
        createdAt: 1,
      },
    };
    const img2 = {
      kind: "image" as const,
      metadata: {
        id: "img-modal",
        mimeType: "image/png",
        storageType: "desktop-file" as const,
        storageKey: "/tmp/img-modal.png",
        createdAt: 2,
      },
    };
    const imgFinalized = {
      kind: "image" as const,
      metadata: {
        id: "img-sent",
        mimeType: "image/png",
        storageType: "desktop-file" as const,
        storageKey: "/tmp/img-sent.png",
        createdAt: 3,
      },
    };

    const state: DraftStoreState = {
      drafts: {
        textOnly: {
          input: { text: "plain", attachments: [] },
          lifecycle: "active",
          updatedAt: 1,
          version: 1,
        },
        withImage: {
          input: { text: "pic", attachments: [img1] },
          lifecycle: "active",
          updatedAt: 2,
          version: 1,
        },
        finalized: {
          input: { text: "", attachments: [imgFinalized] },
          lifecycle: "sent",
          updatedAt: 3,
          version: 2,
        },
        malformed: {
          input: {
            text: "bad",
            attachments: [{ kind: "invalid" }],
          } as unknown as DraftRecord["input"],
          lifecycle: "active",
          updatedAt: 4,
          version: 1,
        },
      },
      createModalDraft: {
        input: { text: "modal", attachments: [img2] },
        lifecycle: "active",
        updatedAt: 5,
        version: 1,
      },
    };

    expect([...collectReferencedAttachmentIdsFromState(state)].sort()).toEqual([
      "img-active",
      "img-modal",
    ]);
    // Second call hits the drafts WeakMap cache and returns an equivalent Set.
    expect([...collectReferencedAttachmentIdsFromState(state)].sort()).toEqual([
      "img-active",
      "img-modal",
    ]);
  });

  it("returns the same drafts reference when pruneFinalizedDraftRecords has nothing to prune and prunes once TTL elapses", () => {
    const drafts: Record<string, DraftRecord> = {
      active: {
        input: { text: "a", attachments: [] },
        lifecycle: "active",
        updatedAt: 0,
        version: 1,
      },
      recentSent: {
        input: { text: "", attachments: [] },
        lifecycle: "sent",
        updatedAt: 1_000,
        version: 2,
      },
    };

    // Before TTL: zero-copy no-op (both initial scan and cached repeat call).
    const beforeTtl = 1_000 + FINALIZED_DRAFT_TTL_MS - 1;
    expect(pruneFinalizedDraftRecords({ drafts, nowMs: beforeTtl })).toBe(drafts);
    expect(pruneFinalizedDraftRecords({ drafts, nowMs: beforeTtl })).toBe(drafts);

    // At TTL boundary: prunes recentSent and keeps active.
    const atTtl = 1_000 + FINALIZED_DRAFT_TTL_MS;
    const pruned = pruneFinalizedDraftRecords({ drafts, nowMs: atTtl });
    expect(pruned).not.toBe(drafts);
    expect(pruned.recentSent).toBeUndefined();
    expect(pruned.active).toBe(drafts.active);

    // Subsequent calls on pruned (all active) return the same reference.
    expect(pruneFinalizedDraftRecords({ drafts: pruned, nowMs: atTtl + 1_000_000 })).toBe(pruned);
  });

  it("matches UserComposerAttachmentSchema and DraftStoreStateSchema across plugin_resource, agent_attachment, stripping, defaults, and invalid cases", () => {
    const validPluginResource = {
      kind: "plugin_resource",
      pluginId: "linear",
      sourceId: "issues",
      sourceTitle: "Linear",
      sourceIcon: { svg: "<svg/>" },
      item: {
        id: "1",
        identifier: "ENG-1",
        title: "Title",
        subtitle: "Sub",
        url: "https://linear.app/issue/ENG-1",
        text: "Issue text",
        resourceType: "issue",
      },
    };
    const pluginResourceWithUnknownKeys = {
      ...validPluginResource,
      extraTop: 1,
      sourceIcon: { svg: "<svg/>", extraIcon: true },
      item: { ...validPluginResource.item, extraItem: "drop-me" },
    };
    const agentAttachments: unknown[] = [
      {
        kind: "agent_attachment",
        attachment: {
          type: "forge_change_request",
          mimeType: "application/paseo-forge-change-request",
          number: 42,
          title: "PR",
          url: "https://example.com/pr/42",
          body: null,
          baseRefName: "main",
          headRefName: "feat",
          extraField: "strip-me",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "forge_change_request",
          mimeType: "application/paseo-forge-change-request",
          forge: "gitlab",
          number: 43,
          title: "MR",
          url: "https://gitlab.example.com/mr/43",
          projectPath: "org/repo",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "forge_issue",
          mimeType: "application/paseo-forge-issue",
          number: 7,
          title: "Bug",
          url: "https://example.com/issues/7",
          extra: true,
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 10,
          title: "Legacy PR",
          url: "https://github.com/org/repo/pull/10",
          body: "desc",
          extra: 123,
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 11,
          title: "Legacy Issue",
          url: "https://github.com/org/repo/issues/11",
          extra: 456,
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          title: "History",
          text: "hello",
          externalResource: {
            provider: "linear",
            providerLabel: "Linear",
            resourceType: "issue",
            id: "id-1",
            identifier: "ENG-1",
            title: "T",
            url: "https://linear.app/1",
            extraMeta: true,
          },
          extraText: "strip",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          contextKind: "other_kind",
          title: null,
          text: "dropped contextKind",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/repo",
          mode: "base",
          baseRef: "main",
          extraReview: true,
          comments: [
            {
              filePath: "src/a.ts",
              side: "new",
              lineNumber: 12,
              body: "nit",
              extraComment: 1,
              context: {
                hunkHeader: "@@ -1,2 +1,2 @@",
                extraContext: 2,
                targetLine: {
                  oldLineNumber: null,
                  newLineNumber: 12,
                  type: "add",
                  content: "+const x = 1;",
                  extraLine: 3,
                },
                lines: [
                  {
                    oldLineNumber: 11,
                    newLineNumber: 11,
                    type: "context",
                    content: " const y = 0;",
                    extraLine: 4,
                  },
                ],
              },
            },
          ],
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "uploaded_file",
          id: "u1",
          fileName: "a.png",
          mimeType: "image/png",
          size: 0,
          path: "/tmp/a.png",
          role: "image",
          extraUpload: "strip",
        },
      },
    ];

    const invalidAttachments: unknown[] = [
      { ...validPluginResource, pluginId: "" },
      { ...validPluginResource, sourceIcon: { svg: "" } },
      { ...validPluginResource, item: { ...validPluginResource.item, url: "not-a-url" } },
      {
        kind: "agent_attachment",
        attachment: {
          type: "uploaded_file",
          id: "u1",
          fileName: "a.png",
          mimeType: "image/png",
          size: 10,
          path: "/tmp/a.png",
        },
        extraWrapperKey: true,
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "forge_issue",
          mimeType: "application/paseo-forge-issue",
          number: 0,
          title: "bad",
          url: "https://example.com",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "uploaded_file",
          id: "u1",
          fileName: "a.png",
          mimeType: "image/png",
          size: -1,
          path: "/tmp/a.png",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "uploaded_file",
          id: "u1",
          fileName: "a.png",
          mimeType: "image/png",
          size: 1,
          path: "/tmp/a.png",
          role: "video",
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/repo",
          mode: "invalid-mode",
          comments: [],
        },
      },
      {
        kind: "agent_attachment",
        attachment: {
          type: "text",
          mimeType: "text/plain",
          text: "hi",
          externalResource: { provider: "p" },
        },
      },
    ];

    const allAttachmentCandidates: unknown[] = [
      validPluginResource,
      pluginResourceWithUnknownKeys,
      ...agentAttachments,
      ...invalidAttachments,
    ];

    for (const candidate of allAttachmentCandidates) {
      expect(isUserComposerAttachment(candidate)).toBe(
        UserComposerAttachmentSchema.safeParse(candidate).success,
      );
    }

    const makeRecord = (attachments: unknown[], extra: Record<string, unknown> = {}) => ({
      input: { text: "draft", attachments },
      lifecycle: "active",
      updatedAt: 1000,
      version: 1,
      ...extra,
    });

    const stateCandidates: unknown[] = [
      {
        drafts: {
          pluginClean: makeRecord([validPluginResource]),
          pluginStrip: makeRecord([pluginResourceWithUnknownKeys]),
          agentAll: makeRecord(agentAttachments),
        },
        createModalDraft: makeRecord([pluginResourceWithUnknownKeys]),
      },
      { drafts: {}, createModalDraft: null },
      { drafts: {}, createModalDraft: null, unknownTop: 1 },
      { drafts: [], createModalDraft: null },
      { drafts: { bad: makeRecord(invalidAttachments.slice(0, 1)) }, createModalDraft: null },
      { drafts: { bad: makeRecord([], { extraRecordKey: true }) }, createModalDraft: null },
      { drafts: {}, createModalDraft: makeRecord([], { version: 0 }) },
      { drafts: {} },
      null,
    ];

    for (const candidate of stateCandidates) {
      const zodResult = DraftStoreStateSchema.safeParse(candidate);
      const fastResult = parseDraftStoreState(candidate);
      if (zodResult.success) {
        expect(fastResult).toEqual(zodResult.data);
      } else {
        expect(fastResult).toBeNull();
      }
    }

    // Envelope parsing parity
    const validEnvelopeState = stateCandidates[0];
    const validEnvelopeJson = JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: validEnvelopeState,
    });
    const zodExpected = DraftStoreStateSchema.parse(validEnvelopeState);
    expect(parsePersistedDraftEnvelope(validEnvelopeJson)).toEqual(zodExpected);
    expect(parsePersistedDraftEnvelope(null)).toBeNull();
    expect(parsePersistedDraftEnvelope("")).toBeNull();
    expect(parsePersistedDraftEnvelope("{bad-json")).toBeNull();
    expect(
      parsePersistedDraftEnvelope(
        JSON.stringify({ version: DRAFT_STORE_VERSION - 1, state: validEnvelopeState }),
      ),
    ).toBeNull();
  });
});
