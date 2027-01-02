import { createNewWorkspaceSetup, setupTargetOf } from "@/screens/new-workspace/setup-model";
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
      placementByScope: {},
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
      expect(JSON.parse([...values.values()][0]!).state).toEqual({
        setupByDraftId: {},
        placementByScope: {},
      });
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

test("restores admitted placement and ref action by host and draft after reload", async () => {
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
  const inputs = {
    serverId: "host-a",
    locked: false,
    placement: { kind: "project" as const, id: "project", name: "Repo" },
    canCreateWorktree: true,
    supportsMetadata: true,
    supportsRefActions: true,
    worktrees: [],
  };
  const effects = { persistIsolation: () => {}, syncBaseAttachment: () => {} };
  const setup = createNewWorkspaceSetup(inputs, effects);
  setup.chooseBase({
    kind: "branch",
    name: "release",
    refName: "refs/heads/release",
    accessibilityLabel: "release branch",
  });
  setup.chooseRefAction("branch", "checkout");
  setup.chooseIsolation("worktree");
  const identity = { serverId: "host-a", draftKey: "new-workspace" };
  const placement = {
    creationId: "creation-a",
    target: setupTargetOf(inputs),
    state: setup.getSnapshot(),
  };
  const store = createWorkspaceDraftSubmissionStore();
  const saved = createWorkspaceDraftSetupPersistence(disk, store);
  const restored = createWorkspaceDraftSubmissionStore();
  const reload = createWorkspaceDraftSetupPersistence(disk, restored);
  try {
    await saved.hydrate();
    store.getState().setPlacement({ ...identity, placement });
    store.getState().setPlacement({
      ...identity,
      serverId: "host-b",
      placement: {
        ...placement,
        creationId: "creation-b",
        target: { ...placement.target, serverId: "host-b" },
      },
    });
    await saved.checkpoint();
    await reload.hydrate();
    const recovered = restored.getState().getPlacement(identity);
    expect(recovered).toEqual(placement);
    const form = createNewWorkspaceSetup(
      { ...inputs, placement: { kind: "unset" } },
      effects,
      recovered,
    );
    form.syncInputs(inputs);
    expect(form.getSnapshot()).toEqual(setup.getSnapshot());
    expect(form.checkoutRequestFor(form.getSnapshot().pickerSelection.selectedItem)).toEqual({
      action: "checkout",
      refName: "release",
    });
    restored.getState().clearPlacement({ ...identity, creationId: "older-creation" });
    expect(restored.getState().getPlacement(identity)).toEqual(placement);
    restored.getState().clearPlacement({ ...identity, creationId: "creation-a" });
    await reload.checkpoint();
    expect(restored.getState().getPlacement(identity)).toBeUndefined();
    expect(restored.getState().getPlacement({ ...identity, serverId: "host-b" })?.creationId).toBe(
      "creation-b",
    );
    form.syncInputs({
      ...inputs,
      placement: { kind: "project", id: "another-project", name: "Another" },
    });
    expect(form.getSnapshot().pickerSelection.selectedItem).toBeNull();
    expect(form.getSnapshot().refActions).toEqual({});
    const otherHost = createNewWorkspaceSetup(
      { ...inputs, serverId: "host-b" },
      effects,
      recovered,
    );
    expect(otherHost.getSnapshot().pickerSelection.selectedItem).toBeNull();
  } finally {
    saved.dispose();
    reload.dispose();
  }
});

test("peer setup writes preserve admitted placement, inherited options and consumed clears", async () => {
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
  const inputs = {
    serverId: "host",
    locked: false,
    placement: { kind: "project" as const, id: "project", name: "Repo" },
    canCreateWorktree: true,
    supportsMetadata: true,
    supportsRefActions: true,
    worktrees: [],
  };
  const setup = createNewWorkspaceSetup(inputs, {
    persistIsolation: () => {},
    syncBaseAttachment: () => {},
  });
  setup.chooseBase({
    kind: "branch",
    name: "release",
    refName: "refs/heads/release",
    accessibilityLabel: "release",
  });
  const identity = { serverId: "host", draftKey: "source" };
  const placement = {
    creationId: "pending",
    target: setupTargetOf(inputs),
    state: setup.getSnapshot(),
  };
  const first = createWorkspaceDraftSubmissionStore();
  const peer = createWorkspaceDraftSubmissionStore();
  const persistence = createWorkspaceDraftSetupPersistence(disk, first);
  const peerPersistence = createWorkspaceDraftSetupPersistence(disk, peer);
  const restored = createWorkspaceDraftSubmissionStore();
  const reload = createWorkspaceDraftSetupPersistence(disk, restored);
  try {
    await Promise.all([persistence.hydrate(), peerPersistence.hydrate()]);
    first.getState().setDraftSetup({
      draftId: "pending",
      setup: {
        provider: "mock",
        cwd: "/repo",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: { inherited: true },
      },
    });
    first.getState().setDraftSetup({
      draftId: "unrelated-consumed",
      ...first.getState().setupByDraftId.pending!,
    });
    first.getState().setPlacement({ ...identity, placement });
    peer.getState().setDraftSetup({
      draftId: "other",
      setup: {
        provider: "mock",
        cwd: "/repo",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: {},
      },
    });
    await Promise.all([persistence.checkpoint(), peerPersistence.checkpoint()]);
    await reload.hydrate();
    expect(restored.getState().getPlacement(identity)).toEqual(placement);
    expect(restored.getState().setupByDraftId.pending?.setup.providerOptions).toEqual({
      inherited: true,
    });
    expect(restored.getState().setupByDraftId.other).toBeDefined();
    first.getState().clearPlacement({ ...identity, creationId: "pending" });
    first.getState().clearDraftSetup({ draftId: "pending" });
    first.getState().clearDraftSetup({ draftId: "unrelated-consumed" });
    await persistence.checkpoint();
    restored.getState().setDraftSetup({
      draftId: "third",
      setup: {
        provider: "mock",
        cwd: "/repo",
        modeId: null,
        model: null,
        thinkingOptionId: null,
        providerOptions: {},
      },
    });
    await reload.checkpoint();
    const after = createWorkspaceDraftSubmissionStore();
    const afterPersistence = createWorkspaceDraftSetupPersistence(disk, after);
    try {
      await afterPersistence.hydrate();
      expect(after.getState().getPlacement(identity)).toBeUndefined();
      expect(after.getState().setupByDraftId.pending).toBeUndefined();
      expect(Object.keys(after.getState().setupByDraftId).sort()).toEqual(["other", "third"]);
      restored
        .getState()
        .setPlacement({ ...identity, placement: { ...placement, creationId: "new-task" } });
      await reload.checkpoint({ draftId: "pending" });
      const readmitted = createWorkspaceDraftSubmissionStore();
      const readmittedPersistence = createWorkspaceDraftSetupPersistence(disk, readmitted);
      try {
        await readmittedPersistence.hydrate();
        expect(readmitted.getState().getPlacement(identity)?.creationId).toBe("new-task");
        expect(readmitted.getState().setupByDraftId.pending?.setup.providerOptions).toEqual({
          inherited: true,
        });
        expect(readmitted.getState().setupByDraftId["unrelated-consumed"]).toBeUndefined();
      } finally {
        readmittedPersistence.dispose();
      }
    } finally {
      afterPersistence.dispose();
    }
  } finally {
    persistence.dispose();
    peerPersistence.dispose();
    reload.dispose();
  }
});
