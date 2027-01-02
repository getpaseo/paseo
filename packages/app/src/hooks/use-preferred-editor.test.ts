import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createPreferredEditorPreference,
  resolvePreferredEditorId,
  resolvePreferredEditorIds,
  togglePreferredEditorId,
} from "./use-preferred-editor";

describe("resolvePreferredEditorId", () => {
  it("keeps the stored editor when it is still available", () => {
    expect(resolvePreferredEditorId(["cursor", "vscode"], "vscode")).toBe("vscode");
  });

  it("picks the first available match from a multi-select list", () => {
    expect(
      resolvePreferredEditorId(
        ["cursor", "rustrover", "webstorm"],
        ["workspace-link:Open in Code", "webstorm", "rustrover"],
      ),
    ).toBe("webstorm");
  });

  it("falls back to the first available editor when the stored one is missing", () => {
    expect(resolvePreferredEditorId(["zed", "finder"], "cursor")).toBe("zed");
    expect(resolvePreferredEditorId(["zed", "finder"], ["cursor", "vscode"])).toBe("zed");
  });

  it("falls back when a platform-specific file manager target is unavailable", () => {
    expect(resolvePreferredEditorId(["explorer", "vscode"], "finder")).toBe("explorer");
  });

  it("keeps unknown editor ids when they are still available", () => {
    expect(resolvePreferredEditorId(["unknown-editor", "cursor"], "unknown-editor")).toBe(
      "unknown-editor",
    );
  });

  it("keeps custom script target ids as plain strings", () => {
    expect(resolvePreferredEditorId(["script:open-in-nvim", "cursor"], "script:open-in-nvim")).toBe(
      "script:open-in-nvim",
    );
  });

  it("returns null when no editors are available", () => {
    expect(resolvePreferredEditorId([], "cursor")).toBeNull();
  });
});

describe("resolvePreferredEditorIds", () => {
  it("defaults to the first available editor when no preference is stored", () => {
    expect(resolvePreferredEditorIds(["cursor", "vscode", "webstorm"], null)).toEqual(["cursor"]);
  });

  it("preserves an explicitly empty selection", () => {
    expect(resolvePreferredEditorIds(["cursor", "vscode"], [])).toEqual([]);
  });

  it("returns all matching stored editors in available menu order", () => {
    expect(
      resolvePreferredEditorIds(
        ["open-in-code", "cursor", "vscode", "rustrover", "webstorm"],
        ["webstorm", "vscode", "missing"],
      ),
    ).toEqual(["vscode", "webstorm"]);
  });

  it("falls back to the first available editor when none of the stored editors are installed", () => {
    expect(resolvePreferredEditorIds(["zed", "files"], ["cursor", "vscode"])).toEqual(["zed"]);
  });

  it("returns empty while loading or when no targets exist", () => {
    expect(resolvePreferredEditorIds(["cursor"], undefined)).toEqual([]);
    expect(resolvePreferredEditorIds([], ["cursor"])).toEqual([]);
  });
});

describe("togglePreferredEditorId", () => {
  it("adds a second editor alongside the default first editor", () => {
    expect(
      togglePreferredEditorId({
        availableEditorIds: ["cursor", "vscode", "webstorm"],
        storedEditorIds: null,
        targetId: "webstorm",
      }),
    ).toEqual(["cursor", "webstorm"]);
  });

  it("allows unchecking the default editor down to an empty list", () => {
    expect(
      togglePreferredEditorId({
        availableEditorIds: ["cursor", "vscode"],
        storedEditorIds: null,
        targetId: "cursor",
      }),
    ).toEqual([]);
  });

  it("removes one checked editor while keeping the rest", () => {
    expect(
      togglePreferredEditorId({
        availableEditorIds: ["cursor", "vscode", "webstorm", "files"],
        storedEditorIds: ["vscode", "webstorm", "files"],
        targetId: "webstorm",
      }),
    ).toEqual(["vscode", "files"]);
  });
});

describe("project editor preferences", () => {
  it("changing one project leaves another project's cached and persisted choice unchanged", async () => {
    await AsyncStorage.clear();
    await AsyncStorage.setItem("@paseo:preferred-editor", "vscode");
    const queryClient = new QueryClient();
    const projectA = createPreferredEditorPreference({
      scope: { serverId: "host", projectId: "project-a" },
      queryClient,
      storage: AsyncStorage,
    });
    const projectB = createPreferredEditorPreference({
      scope: { serverId: "host", projectId: "project-b" },
      queryClient,
      storage: AsyncStorage,
    });
    expect(await queryClient.fetchQuery(projectA.queryOptions)).toEqual(["vscode"]);
    expect(await queryClient.fetchQuery(projectB.queryOptions)).toEqual(["vscode"]);
    await projectA.updateMany(["cursor", "webstorm"]);
    expect(await queryClient.fetchQuery(projectA.queryOptions)).toEqual(["cursor", "webstorm"]);
    expect(await queryClient.fetchQuery(projectB.queryOptions)).toEqual(["vscode"]);
    queryClient.clear();
    expect(await queryClient.fetchQuery(projectA.queryOptions)).toEqual(["cursor", "webstorm"]);
    expect(await queryClient.fetchQuery(projectB.queryOptions)).toEqual(["vscode"]);
    expect(await AsyncStorage.getItem("@paseo:preferred-editor")).toBe("vscode");
    queryClient.clear();
  });

  it("migrates from legacy project-scoped single editor storage and keeps an empty list persisted", async () => {
    await AsyncStorage.clear();
    await AsyncStorage.setItem(
      `@paseo:preferred-editor:${JSON.stringify(["host", "project-legacy"])}`,
      "rustrover",
    );
    const queryClient = new QueryClient();
    const preference = createPreferredEditorPreference({
      scope: { serverId: "host", projectId: "project-legacy" },
      queryClient,
      storage: AsyncStorage,
    });
    expect(await queryClient.fetchQuery(preference.queryOptions)).toEqual(["rustrover"]);
    await preference.updateMany([]);
    queryClient.clear();
    expect(await queryClient.fetchQuery(preference.queryOptions)).toEqual([]);
    queryClient.clear();
  });

  it("shares a choice across workspaces of the same project while isolating hosts", async () => {
    await AsyncStorage.clear();
    const queryClient = new QueryClient();
    const root = createPreferredEditorPreference({
      scope: { serverId: "host-a", projectId: "project" },
      queryClient,
      storage: AsyncStorage,
    });
    const worktree = createPreferredEditorPreference({
      scope: { serverId: "host-a", projectId: "project" },
      queryClient,
      storage: AsyncStorage,
    });
    const otherHost = createPreferredEditorPreference({
      scope: { serverId: "host-b", projectId: "project" },
      queryClient,
      storage: AsyncStorage,
    });
    await root.updateMany(["zed", "files"]);
    expect(await queryClient.fetchQuery(worktree.queryOptions)).toEqual(["zed", "files"]);
    expect(await queryClient.fetchQuery(otherHost.queryOptions)).toBeNull();
    queryClient.clear();
    expect(await queryClient.fetchQuery(worktree.queryOptions)).toEqual(["zed", "files"]);
    expect(await queryClient.fetchQuery(otherHost.queryOptions)).toBeNull();
    queryClient.clear();
  });

  it("stores independent selections for no-project workspaces keyed by path", async () => {
    await AsyncStorage.clear();
    const queryClient = new QueryClient();
    const folderA = createPreferredEditorPreference({
      scope: { serverId: "host", projectId: null, workspacePath: "/tmp/folder-a" },
      queryClient,
      storage: AsyncStorage,
    });
    const folderB = createPreferredEditorPreference({
      scope: { serverId: "host", projectId: null, workspacePath: "/tmp/folder-b" },
      queryClient,
      storage: AsyncStorage,
    });
    await folderA.updateMany(["rustrover", "webstorm"]);
    expect(await queryClient.fetchQuery(folderA.queryOptions)).toEqual(["rustrover", "webstorm"]);
    expect(await queryClient.fetchQuery(folderB.queryOptions)).toBeNull();
    queryClient.clear();
  });

  it("preserves the previous choice when saving fails", async () => {
    await AsyncStorage.clear();
    await AsyncStorage.setItem("@paseo:preferred-editor", "vscode");
    const queryClient = new QueryClient();
    const preference = createPreferredEditorPreference({
      scope: { serverId: "host", projectId: "project" },
      queryClient,
      storage: {
        getItem: AsyncStorage.getItem,
        removeItem: AsyncStorage.removeItem,
        async setItem() {
          throw new Error("Storage is full");
        },
      },
    });
    expect(await queryClient.fetchQuery(preference.queryOptions)).toEqual(["vscode"]);
    await expect(preference.update("cursor")).rejects.toThrow("Storage is full");
    expect(await queryClient.fetchQuery(preference.queryOptions)).toEqual(["vscode"]);
    queryClient.clear();
  });
});
