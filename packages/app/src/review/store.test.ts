import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import type { ParsedDiffFile } from "@/git/use-diff-query";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  buildReviewAttachmentSnapshot,
  buildReviewDraftKey,
  addReviewDraftComment,
  saveReviewDraftComment,
  clearSentReviewDraftComments,
  getReviewDraftComments,
  resetReviewDraftStore,
  useReviewDraftStore,
} from "./store";
import {
  addCommentToState,
  clearReviewInState,
  deleteCommentFromState,
  normalizePersistedState,
  type ReviewDraftComment,
  type ReviewDraftStoreState,
  serializeReviewDraftState,
  SerializedReviewDraftStateSchema,
  updateCommentInState,
} from "./state";

function emptyState(): ReviewDraftStoreState {
  return { drafts: {} };
}

function makeComment(overrides: Partial<ReviewDraftComment> = {}): ReviewDraftComment {
  return {
    id: "comment-1",
    filePath: "src/example.ts",
    side: "new",
    lineNumber: 41,
    body: "Please simplify this.",
    createdAt: "2026-04-21T00:00:00.000Z",
    updatedAt: "2026-04-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeFile(): ParsedDiffFile {
  return {
    path: "src/example.ts",
    isNew: false,
    isDeleted: false,
    additions: 1,
    deletions: 1,
    status: "ok",
    hunks: [
      {
        oldStart: 40,
        oldCount: 4,
        newStart: 40,
        newCount: 4,
        lines: [
          { type: "header", content: "@@ -40,4 +40,4 @@" },
          { type: "context", content: "const before = true;" },
          { type: "remove", content: "const value = oldValue;" },
          { type: "add", content: "const value = newValue;" },
          { type: "context", content: "return value;" },
        ],
      },
    ],
  };
}

function createMemoryStorage(): StateStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => {
      values.set(key, value);
    },
    removeItem: async (key) => {
      values.delete(key);
    },
  };
}

describe("buildReviewDraftKey", () => {
  it("scopes by server, workspace-or-cwd, diff mode, base ref, and whitespace mode", () => {
    const base = buildReviewDraftKey({
      serverId: " local ",
      workspaceId: " workspace-1 ",
      cwd: "/repo",
      mode: "base",
      baseRef: " main ",
      ignoreWhitespace: false,
    });

    expect(base).toBe(
      "review:server=local:workspace=workspace-1:mode=base:base=main:ignoreWhitespace=false",
    );
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: "workspace-1",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: true,
      }),
    ).not.toBe(base);
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: null,
        cwd: "/repo/",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: false,
      }),
    ).toBe("review:server=local:cwd=%2Frepo:mode=base:base=main:ignoreWhitespace=false");
  });
});

describe("normalizePersistedState", () => {
  it("keeps v1 review comments for migration while dropping the legacy mode field", async () => {
    const backing = createMemoryStorage();
    const legacyState = {
      drafts: { "review:key": [makeComment()] },
      activeModesByScope: { "review:scope": "base" },
    };
    backing.values.set(
      "@paseo:review-draft-store",
      JSON.stringify({ state: legacyState, version: 1 }),
    );
    const storage = createValidatedPersistStorage(backing, SerializedReviewDraftStateSchema);

    const stored = await storage.getItem("@paseo:review-draft-store");
    const normalized = normalizePersistedState(stored?.state);

    expect(normalized.drafts["review:key"]).toEqual([makeComment()]);
    expect(backing.values.has("@paseo:review-draft-store")).toBe(true);
  });

  it("rejects the complete payload when any draft comment or field is invalid", () => {
    const normalized = normalizePersistedState({
      drafts: {
        "review:key": [
          {
            id: "comment-1",
            filePath: "src/example.ts",
            side: "new",
            lineNumber: 41,
            body: "Keep me.",
            createdAt: "2026-04-21T00:00:00.000Z",
            updatedAt: "2026-04-21T00:00:00.000Z",
          },
          { id: "bad", filePath: "src/example.ts" },
        ],
      },
      // Old persisted field — must be tolerated and ignored, not migrated.
      activeModesByScope: {
        "review:scope:base": "base",
        "review:scope:dirty": "uncommitted",
      },
    });

    expect(normalized.drafts).toEqual({});
  });

  it("returns empty state for null, non-object, or malformed inputs", () => {
    expect(normalizePersistedState(null)).toEqual({ drafts: {} });
    expect(normalizePersistedState("nope")).toEqual({ drafts: {} });
    expect(normalizePersistedState({ drafts: [] })).toEqual({ drafts: {} });
  });

  it("matches SerializedReviewDraftStateSchema across valid, unknown-key, datetime, and edge-case inputs", () => {
    const zodNormalize = (input: unknown): ReviewDraftStoreState => {
      const result = SerializedReviewDraftStateSchema.safeParse(input);
      return { drafts: result.success ? result.data.drafts : {} };
    };

    const validTimestamps = [
      "2026-04-21T00:00Z",
      "2026-04-21T23:59:59Z",
      "2026-04-21T00:00:00.1Z",
      "2026-04-21T00:00:00.123456789Z",
      "2026-04-21T12:34:56+08:00",
      "2026-04-21T12:34:56.789-05:30",
      "2024-02-29T00:00:00Z",
      "2000-02-29T00:00:00+00:00",
    ];
    const invalidTimestamps = [
      "",
      "2026-04-21",
      "2026-04-21T00:00:00",
      "2026-04-21T00:00:00z",
      "2026-04-21 00:00:00Z",
      "2026-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-04-00T00:00:00Z",
      "2026-04-21T24:00:00Z",
      "2026-04-21T00:60:00Z",
      "2026-04-21T00:00:60Z",
      "2026-04-21T00:00:00.Z",
      "2026-04-21T00:00.123Z",
      "2026-04-21T00:00:00+24:00",
      "2026-04-21T00:00:00+08:60",
      "2026-04-21T00:00:00+0800",
      "2026-04-21T00:00:00Z ",
    ];

    const nullProtoDrafts = Object.create(null) as Record<string, ReviewDraftComment[]>;
    nullProtoDrafts["review:null-proto"] = [makeComment()];

    const withProtoKey = JSON.parse(
      `{"drafts":{"__proto__":[123],"review:k":[${JSON.stringify(makeComment())}]}}`,
    );

    const cases: unknown[] = [
      ...validTimestamps.map((ts) => ({
        drafts: { "review:k": [makeComment({ createdAt: ts, updatedAt: ts })] },
      })),
      ...invalidTimestamps.map((ts) => ({
        drafts: { "review:k": [makeComment({ createdAt: ts })] },
      })),
      // Unknown keys rejected by strictObject at both top level and comment level
      { drafts: {}, extra: 1 },
      { drafts: {}, extra: undefined },
      { drafts: { "review:k": [{ ...makeComment(), extra: true }] } },
      { drafts: { "review:k": [{ ...makeComment(), extra: undefined }] } },
      // activeModesByScope validation
      { drafts: { "review:k": [makeComment()] }, activeModesByScope: undefined },
      { drafts: { "review:k": [makeComment()] }, activeModesByScope: { s: "base" } },
      { drafts: { "review:k": [makeComment()] }, activeModesByScope: { s: "uncommitted" } },
      { drafts: { "review:k": [makeComment()] }, activeModesByScope: { s: "all" } },
      { drafts: { "review:k": [makeComment()] }, activeModesByScope: [] },
      // lineNumber and side edge cases
      { drafts: { "review:k": [makeComment({ side: "old" })] } },
      { drafts: { "review:k": [makeComment({ side: "both" as ReviewDraftComment["side"] })] } },
      { drafts: { "review:k": [makeComment({ lineNumber: 0 })] } },
      { drafts: { "review:k": [makeComment({ lineNumber: -5 })] } },
      { drafts: { "review:k": [makeComment({ lineNumber: 1.5 })] } },
      { drafts: { "review:k": [makeComment({ lineNumber: Number.MAX_SAFE_INTEGER })] } },
      { drafts: { "review:k": [makeComment({ lineNumber: Number.MAX_SAFE_INTEGER + 1 })] } },
      { drafts: { "review:k": [makeComment({ lineNumber: Number.NaN })] } },
      // Null-prototype and __proto__ keys
      { drafts: nullProtoDrafts },
      withProtoKey,
    ];

    for (const input of cases) {
      expect(normalizePersistedState(input)).toEqual(zodNormalize(input));
    }
  });
});

describe("serializeReviewDraftState", () => {
  it("serialized output does not contain the legacy activeModesByScope field", () => {
    const state = addCommentToState(emptyState(), { key: "review:key", comment: makeComment() });

    const serialized = serializeReviewDraftState(state);

    expect(Object.keys(serialized)).toEqual(["drafts"]);
    expect("activeModesByScope" in serialized).toBe(false);
    expect(serialized.drafts["review:key"]).toHaveLength(1);
  });
});

describe("review draft reducers", () => {
  it("adds, updates, and deletes draft comments by key", () => {
    let state = emptyState();
    const comment = makeComment();

    state = addCommentToState(state, { key: "review:key", comment });
    expect(state.drafts["review:key"]).toEqual([comment]);

    state = updateCommentInState(state, {
      key: "review:key",
      id: comment.id,
      updates: { body: "Please simplify this condition." },
      updatedAt: "2026-04-21T00:01:00.000Z",
    });
    expect(state.drafts["review:key"]?.[0]).toEqual({
      ...comment,
      body: "Please simplify this condition.",
      updatedAt: "2026-04-21T00:01:00.000Z",
    });

    state = deleteCommentFromState(state, { key: "review:key", id: comment.id });
    expect(state.drafts["review:key"]).toEqual([]);
  });

  it("keeps state identity on no-op updates, deletes, and clears", () => {
    const state = addCommentToState(emptyState(), {
      key: "review:key",
      comment: makeComment(),
    });

    expect(
      updateCommentInState(state, {
        key: "review:key",
        id: "missing",
        updates: { body: "x" },
        updatedAt: "2026-04-21T00:01:00.000Z",
      }),
    ).toBe(state);
    expect(deleteCommentFromState(state, { key: "review:key", id: "missing" })).toBe(state);
    expect(clearReviewInState(state, { key: "other-key" })).toBe(state);
  });
});

describe("buildReviewAttachmentSnapshot", () => {
  it("builds a bounded workspace review attachment and skips missing targets", () => {
    const snapshot = buildReviewAttachmentSnapshot({
      reviewDraftKey: "review:key",
      cwd: "/repo",
      mode: "base",
      baseRef: "main",
      comments: [
        {
          id: "comment-1",
          filePath: "src/example.ts",
          side: "new",
          lineNumber: 41,
          body: "Please simplify this.",
          createdAt: "2026-04-21T00:00:00.000Z",
          updatedAt: "2026-04-21T00:00:00.000Z",
        },
        {
          id: "comment-2",
          filePath: "src/missing.ts",
          side: "new",
          lineNumber: 99,
          body: "This target is stale.",
          createdAt: "2026-04-21T00:00:00.000Z",
          updatedAt: "2026-04-21T00:00:00.000Z",
        },
      ],
      diffFiles: [makeFile()],
    });

    expect(snapshot).toEqual({
      kind: "review",
      reviewDraftKey: "review:key",
      commentCount: 1,
      attachment: {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        comments: [
          {
            filePath: "src/example.ts",
            side: "new",
            lineNumber: 41,
            body: "Please simplify this.",
            context: {
              hunkHeader: "@@ -40,4 +40,4 @@",
              targetLine: {
                oldLineNumber: null,
                newLineNumber: 41,
                type: "add",
                content: "const value = newValue;",
              },
              lines: [
                {
                  oldLineNumber: 40,
                  newLineNumber: 40,
                  type: "context",
                  content: "const before = true;",
                },
                {
                  oldLineNumber: 41,
                  newLineNumber: null,
                  type: "remove",
                  content: "const value = oldValue;",
                },
                {
                  oldLineNumber: null,
                  newLineNumber: 41,
                  type: "add",
                  content: "const value = newValue;",
                },
                {
                  oldLineNumber: 42,
                  newLineNumber: 42,
                  type: "context",
                  content: "return value;",
                },
              ],
            },
          },
        ],
      },
    });
  });
});

describe("successful feedback cleanup", () => {
  it("clears sent versions only, preserving edits, additions and other workspace drafts", () => {
    resetReviewDraftStore();
    const first = addReviewDraftComment({ key: "first", comment: makeComment() });
    const edited = addReviewDraftComment({
      key: "first",
      comment: makeComment({ id: "edited", body: "Before send" }),
    });
    const other = addReviewDraftComment({ key: "other", comment: makeComment({ id: "other" }) });
    useReviewDraftStore.getState().updateComment({
      key: "first",
      id: edited.id,
      updates: { body: "After send" },
      updatedAt: edited.updatedAt,
    });
    const added = addReviewDraftComment({ key: "first", comment: makeComment({ id: "added" }) });
    clearSentReviewDraftComments({ key: "first", comments: [first, edited] });
    expect(getReviewDraftComments("first")).toEqual([{ ...edited, body: "After send" }, added]);
    expect(getReviewDraftComments("other")).toEqual([other]);
    resetReviewDraftStore();
  });
});

it("saves an acknowledged open edit as a new version and keeps subsequent edits on that record", () => {
  resetReviewDraftStore();
  const submitted = addReviewDraftComment({ key: "first", comment: makeComment() });
  clearSentReviewDraftComments({ key: "first", comments: [submitted] });
  saveReviewDraftComment({
    key: "first",
    id: submitted.id,
    comment: { ...submitted, body: "Open edit after acknowledgement" },
  });
  const restored = getReviewDraftComments("first")![0]!;
  expect(restored.body).toBe("Open edit after acknowledgement");
  expect(restored.id).not.toBe(submitted.id);
  clearSentReviewDraftComments({ key: "first", comments: [submitted] });
  expect(getReviewDraftComments("first")).toEqual([restored]);
  saveReviewDraftComment({
    key: "first",
    id: restored.id,
    comment: { ...restored, body: "Saved again" },
  });
  expect(getReviewDraftComments("first")).toMatchObject([{ id: restored.id, body: "Saved again" }]);
  resetReviewDraftStore();
});
