import { createWorkspaceDraftSubmissionStore } from "./workspace-draft-submission-store";
import { createWorkspaceDraftSetupPersistence } from "./workspace-draft-setup-persistence";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transformFileSync } from "@babel/core";
import { expect, test } from "vitest";
import type { useWorkspaceDraftSubmissionStore } from "./workspace-draft-submission-store";

// Exercise the emitted app code: plain TypeScript execution misses Expo's omit bug.
function loadProductionStore() {
  const filename = fileURLToPath(new URL("./workspace-draft-submission-store.ts", import.meta.url));
  const caller = { name: "metro", platform: "web", isDev: false, supportsStaticESM: false };
  const result = transformFileSync(filename, {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    envName: "production",
    caller,
  });
  if (!result?.code) throw new Error("Expo produced no store code");
  const module = {
    exports: {} as { useWorkspaceDraftSubmissionStore: typeof useWorkspaceDraftSubmissionStore },
  };
  new Function("require", "module", "exports", result.code)(
    createRequire(import.meta.url),
    module,
    module.exports,
  );
  return module.exports.useWorkspaceDraftSubmissionStore;
}

test("the production app consumes a draft once and leaves other drafts pending", () => {
  const store = loadProductionStore();
  const submission = {
    serverId: "server",
    workspaceId: "workspace",
    draftId: "draft-1",
    text: "hello",
    attachments: [],
    cwd: "/repo",
    provider: "codex",
    clientMessageId: "message",
    timestamp: 1,
  } as const;
  store.getState().setPending({ ...submission, attachments: [] });
  store.getState().setPending({ ...submission, attachments: [], draftId: "draft-2" });
  expect(store.getState().consumePending({ ...submission, workspaceId: "wrong" })).toBeNull();
  expect(store.getState().consumePending(submission)).toEqual(submission);
  expect(store.getState().consumePending(submission)).toBeNull();
  expect(Object.keys(store.getState().pendingByDraftId)).toEqual(["draft-2"]);
});

test("checkpoints source setup and inherited options without serializing pending creations", async () => {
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
  const store = createWorkspaceDraftSubmissionStore();
  const persisted = createWorkspaceDraftSetupPersistence(storage, store);
  const setup = {
    provider: "mock",
    cwd: "/repo/subdir",
    modeId: "auto",
    model: "fork-model",
    thinkingOptionId: "high",
    providerOptions: { inherited: true, nested: { review: "required" } },
    systemPrompt: "Inherited prompt",
  };
  try {
    await persisted.hydrate();
    store.getState().setDraftSetup({ draftId: "fork-source", sourceDirectory: "/repo", setup });
    store.getState().setPending({
      serverId: "host",
      workspaceId: "workspace",
      draftId: "fork-source",
      text: "task",
      attachments: [],
      cwd: "/repo",
      provider: "mock",
      clientMessageId: "prompt",
      timestamp: 1,
      agentCreation: { result: new Promise<never>(() => {}) },
    });
    await persisted.checkpoint();
    expect(JSON.parse([...values.values()][0]!).state).toEqual({
      setupByDraftId: { "fork-source": { setup, sourceDirectory: "/repo" } },
    });
    const restored = createWorkspaceDraftSubmissionStore();
    const reload = createWorkspaceDraftSetupPersistence(storage, restored);
    try {
      await reload.hydrate();
      expect(restored.getState().setupByDraftId).toEqual({
        "fork-source": { setup, sourceDirectory: "/repo" },
      });
      expect(restored.getState().pendingByDraftId).toEqual({});
      restored.getState().clearDraftSetup({ draftId: "fork-source" });
      await reload.checkpoint();
      expect(JSON.parse([...values.values()][0]!).state).toEqual({ setupByDraftId: {} });
    } finally {
      reload.dispose();
    }
  } finally {
    persisted.dispose();
  }
});

test("does not overwrite a newer source setup while its persisted setup is loading", async () => {
  const store = createWorkspaceDraftSubmissionStore();
  let release!: (value: null) => void;
  const read = new Promise<null>((resolve) => {
    release = resolve;
  });
  const persisted = createWorkspaceDraftSetupPersistence(
    {
      getItem: () => read,
      setItem: async () => {},
      removeItem: async () => {},
    },
    store,
  );
  try {
    const hydration = persisted.hydrate();
    const setup = {
      provider: "mock",
      cwd: "/newer-repo",
      modeId: null,
      model: null,
      thinkingOptionId: null,
      providerOptions: {},
    };
    store.getState().setDraftSetup({ draftId: "fork-source", setup });
    release(null);
    await hydration;
    expect(store.getState().setupByDraftId["fork-source"]?.setup).toBe(setup);
  } finally {
    persisted.dispose();
  }
});

test("a transient setup read failure can retry without discarding source state", async () => {
  const store = createWorkspaceDraftSubmissionStore();
  let fail = true;
  const persisted = createWorkspaceDraftSetupPersistence(
    {
      getItem: async () => {
        if (fail) throw new Error("Setup read unavailable");
        return null;
      },
      setItem: async () => {},
      removeItem: async () => {},
    },
    store,
  );
  try {
    await expect(persisted.hydrate()).rejects.toThrow("Setup read unavailable");
    expect(persisted.hasHydrated()).toBe(false);
    fail = false;
    await persisted.hydrate();
    expect(persisted.hasHydrated()).toBe(true);
  } finally {
    persisted.dispose();
  }
});
