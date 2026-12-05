import { describe, expect, it } from "vitest";
import { CreateAgentPreferencesService } from "./service";
import {
  applyAgentProfilePreferences,
  mergeCreateAgentSelectionPreferences,
  mergeProjectHostPreference,
  mergeProviderPreferences,
  mergeScopedFormPreferences,
  parseFormPreferences,
  projectPreferenceKey,
  resolveScopedFormPreferences,
} from "./preferences";
import { FakeCreateAgentPreferenceStorage } from "./test-utils/fake-preference-storage";

describe("create agent preferences", () => {
  it("keeps the selected mode after saving model and thinking", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const modelWrite = preferences.update((current) =>
      mergeProviderPreferences({
        preferences: current,
        provider: "codex",
        updates: { model: "gpt-5.5", thinkingByModel: { "gpt-5.5": "high" } },
      }),
    );
    await storage.nextWrite();

    const modeWrite = preferences.update((current) =>
      mergeProviderPreferences({
        preferences: current,
        provider: "codex",
        updates: { mode: "full-access" },
      }),
    );

    expect(storage.pendingWriteCount()).toBe(1);
    storage.finishOldestWrite();
    await modelWrite;

    await storage.nextWrite();
    storage.finishOldestWrite();
    await modeWrite;

    expect(storage.savedPreferences()).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.5",
          thinkingByModel: { "gpt-5.5": "high" },
          mode: "full-access",
        },
      },
    });
  });

  it("does not commit a failed write or leak it into the next update", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const failedWrite = preferences.update({ provider: "claude" });
    await storage.nextWrite();
    storage.failOldestWrite(new Error("disk full"));
    await expect(failedWrite).rejects.toThrow("disk full");

    expect(await preferences.load()).toEqual({});

    const successfulWrite = preferences.update({ isolation: "worktree" });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await successfulWrite;

    expect(storage.savedPreferences()).toEqual({ isolation: "worktree" });
  });

  it("flushes the full create-agent selection into provider preferences", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const saveSelection = preferences.update((current) =>
      mergeCreateAgentSelectionPreferences({
        preferences: current,
        provider: "codex",
        modelId: "gpt-5.5",
        modeId: "full-access",
        thinkingOptionId: "high",
        options: { service_tier: "fast" },
      }),
    );

    await storage.nextWrite();
    storage.finishOldestWrite();
    await saveSelection;

    expect(storage.savedPreferences()).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.5",
          mode: "full-access",
          thinkingByModel: { "gpt-5.5": "high" },
          options: { service_tier: "fast" },
        },
      },
    });
  });

  it("does not erase a saved mode when a later partial update has no mode", () => {
    expect(
      mergeProviderPreferences({
        preferences: {
          provider: "codex",
          providerPreferences: {
            codex: {
              model: "gpt-5.5",
              mode: "full-access",
              thinkingByModel: { "gpt-5.5": "high" },
            },
          },
        },
        provider: "codex",
        updates: {
          model: "gpt-5.6",
          mode: undefined,
          thinkingByModel: undefined,
          options: undefined,
        },
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.6",
          mode: "full-access",
          thinkingByModel: { "gpt-5.5": "high" },
        },
      },
    });
  });

  it("erases a saved mode when a complete selection explicitly has no mode", () => {
    expect(
      mergeCreateAgentSelectionPreferences({
        preferences: {
          provider: "pi",
          providerPreferences: { pi: { model: "anthropic/sonnet", mode: "full-access" } },
        },
        provider: "pi",
        modelId: "anthropic/sonnet",
        modeId: null,
      }),
    ).toEqual({
      provider: "pi",
      providerPreferences: { pi: { model: "anthropic/sonnet" } },
    });
  });

  it("repairs the previous provider while applying a profile", () => {
    expect(
      applyAgentProfilePreferences({
        preferences: {
          provider: "pi",
          providerPreferences: {
            pi: { model: "anthropic/sonnet", mode: "full-access" },
            mock: { model: "ten-second-stream", mode: "load-test" },
          },
        },
        previousProvider: "pi",
        previousProviderModeIds: [],
        provider: "mock",
        modelId: "one-minute-stream",
        modeId: "approval-test",
        thinkingOptionId: "",
        options: {},
      }),
    ).toEqual({
      provider: "mock",
      providerPreferences: {
        pi: { model: "anthropic/sonnet" },
        mock: { model: "one-minute-stream", mode: "approval-test", options: {} },
      },
    });
  });

  it("loads invalid stored preferences as empty preferences", () => {
    expect(parseFormPreferences({ providerPreferences: { codex: { mode: 42 } } })).toEqual({});
  });

  it("strips the explicitly supported legacy location fields", () => {
    expect(
      parseFormPreferences({
        workingDir: "/old/workspace",
        provider: "codex",
        providerPreferences: {
          codex: {
            model: "gpt-5.4-mini",
            mode: "full-access",
            thinkingOptionId: "high",
          },
        },
        serverId: "old-host",
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: {
          model: "gpt-5.4-mini",
          mode: "full-access",
          thinkingByModel: { "gpt-5.4-mini": "high" },
        },
      },
    });
  });

  it("reads preferences saved as featureValues as options", () => {
    expect(
      parseFormPreferences({
        provider: "codex",
        providerPreferences: { codex: { featureValues: { service_tier: "priority" } } },
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: { codex: { options: { service_tier: "priority" } } },
    });
  });

  it("reads a remembered Codex fast_mode as the service tier it meant, so the draft shows Fast", () => {
    expect(
      parseFormPreferences({
        provider: "codex",
        providerPreferences: {
          codex: { options: { fast_mode: true, sandbox_mode: "read-only" } },
          claude: { options: { fast_mode: true } },
        },
      }),
    ).toEqual({
      provider: "codex",
      providerPreferences: {
        codex: { options: { service_tier: "fast", sandbox_mode: "read-only" } },
        claude: { options: { fast_mode: true } },
      },
    });

    expect(
      parseFormPreferences({
        providerPreferences: { codex: { featureValues: { fast_mode: false } } },
      }),
    ).toEqual({ providerPreferences: { codex: { options: { service_tier: "default" } } } });

    // A tier already remembered wins over the key it replaced.
    expect(
      parseFormPreferences({
        providerPreferences: { codex: { options: { fast_mode: true, service_tier: "default" } } },
      }),
    ).toEqual({ providerPreferences: { codex: { options: { service_tier: "default" } } } });
  });

  it("keeps options that are not booleans or strings, such as a profile's sandbox settings", () => {
    const options = {
      sandbox_workspace_write: { network_access: true, writable_roots: ["/tmp"] },
      max_turns: 3,
    };

    expect(
      parseFormPreferences({ provider: "codex", providerPreferences: { codex: { options } } }),
    ).toEqual({ provider: "codex", providerPreferences: { codex: { options } } });
  });

  it("rejects unknown persisted fields outside the explicit legacy shape", () => {
    expect(parseFormPreferences({ provider: "codex", surprise: true })).toEqual({});
  });

  it("persists and reloads the workspace isolation choice", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const save = preferences.update({ isolation: "worktree" });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await save;

    expect(storage.savedPreferences()).toEqual({ isolation: "worktree" });
    expect(await new CreateAgentPreferencesService(storage).load()).toEqual({
      isolation: "worktree",
    });
  });

  it("preserves legacy favourites across preference writes until host migration", async () => {
    const favoriteModels = [{ provider: "claude", modelId: "opus" }];
    const storage = new FakeCreateAgentPreferenceStorage({ stored: { favoriteModels } });
    const preferences = new CreateAgentPreferencesService(storage);

    const save = preferences.update({ isolation: "worktree" });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await save;

    expect(storage.savedPreferences()).toEqual({ favoriteModels, isolation: "worktree" });
  });

  it("treats stored preferences without an isolation choice as undefined", () => {
    expect(parseFormPreferences({ provider: "codex" }).isolation).toBeUndefined();
  });

  it("rejects an unknown isolation value as invalid stored preferences", () => {
    expect(parseFormPreferences({ provider: "codex", isolation: "sandbox" })).toEqual({});
  });

  it("persists and reloads a terminal launch target", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const preferences = new CreateAgentPreferencesService(storage);

    const save = preferences.update({ launchTarget: { kind: "terminal", profileId: "claude" } });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await save;

    expect(storage.savedPreferences()).toEqual({
      launchTarget: { kind: "terminal", profileId: "claude" },
    });
    expect(await new CreateAgentPreferencesService(storage).load()).toEqual({
      launchTarget: { kind: "terminal", profileId: "claude" },
    });
  });

  it("treats stored preferences without a launch target as undefined, defaulting to chat", () => {
    expect(parseFormPreferences({ provider: "codex" }).launchTarget).toBeUndefined();
  });

  it("rejects a terminal launch target missing a profileId as invalid stored preferences", () => {
    expect(parseFormPreferences({ launchTarget: { kind: "terminal" } })).toEqual({});
  });

  it("rejects an unknown launch target kind as invalid stored preferences", () => {
    expect(parseFormPreferences({ launchTarget: { kind: "shell" } })).toEqual({});
  });

  it("isolates provider, model, mode, thinking, isolation, and launch target per project while keeping global fallback for unseen projects", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const service = new CreateAgentPreferencesService(storage);
    const projectA = { serverId: "host-remote", projectId: "proj-a" };
    const projectB = { serverId: "host-local", projectId: "proj-b" };
    const unseenProject = { serverId: "host-local", projectId: "proj-c" };

    const writeA = service.update((current) => {
      const withProvider = mergeCreateAgentSelectionPreferences({
        preferences: current,
        provider: "codex",
        scope: projectA,
        modelId: "gpt-5.4",
        modeId: "auto",
        thinkingOptionId: "high",
        options: { service_tier: "fast" },
      });
      return mergeScopedFormPreferences({
        preferences: withProvider,
        scope: projectA,
        updates: { isolation: "worktree", launchTarget: { kind: "chat" } },
      });
    });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await writeA;

    const writeB = service.update((current) => {
      const withProvider = mergeCreateAgentSelectionPreferences({
        preferences: current,
        provider: "claude",
        scope: projectB,
        modelId: "claude-sonnet-4-6",
        modeId: "plan",
        thinkingOptionId: "medium",
      });
      return mergeScopedFormPreferences({
        preferences: withProvider,
        scope: projectB,
        updates: {
          isolation: "local",
          launchTarget: { kind: "terminal", profileId: "claude" },
        },
      });
    });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await writeB;

    const reloaded = await new CreateAgentPreferencesService(storage).load();

    const resolvedA = resolveScopedFormPreferences(reloaded, projectA);
    expect(resolvedA.provider).toBe("codex");
    expect(resolvedA.isolation).toBe("worktree");
    expect(resolvedA.launchTarget).toEqual({ kind: "chat" });
    expect(resolvedA.providerPreferences?.codex).toEqual({
      model: "gpt-5.4",
      mode: "auto",
      thinkingByModel: { "gpt-5.4": "high" },
      options: { service_tier: "fast" },
    });

    const resolvedB = resolveScopedFormPreferences(reloaded, projectB);
    expect(resolvedB.provider).toBe("claude");
    expect(resolvedB.isolation).toBe("local");
    expect(resolvedB.launchTarget).toEqual({ kind: "terminal", profileId: "claude" });
    expect(resolvedB.providerPreferences?.claude).toEqual({
      model: "claude-sonnet-4-6",
      mode: "plan",
      thinkingByModel: { "claude-sonnet-4-6": "medium" },
    });

    const resolvedC = resolveScopedFormPreferences(reloaded, unseenProject);
    expect(resolvedC).toBe(reloaded);
    expect(resolvedC.provider).toBe("claude");
    expect(resolvedC.isolation).toBe("local");
  });

  it("merges partial project provider preferences over global defaults for the same provider", () => {
    const scope = { serverId: "host-a", projectId: "proj-a" };
    const preferences = {
      provider: "codex",
      isolation: "local" as const,
      providerPreferences: {
        codex: {
          model: "gpt-5.3",
          mode: "auto",
          thinkingByModel: { "gpt-5.3": "low", "gpt-5.4": "low" },
          options: { service_tier: "default", web_search: true },
        },
      },
      projectPreferences: {
        [projectPreferenceKey(scope)]: {
          providerPreferences: {
            codex: {
              model: "gpt-5.4",
              thinkingByModel: { "gpt-5.4": "high" },
              options: { service_tier: "fast" },
            },
          },
        },
      },
    };

    const resolved = resolveScopedFormPreferences(preferences, scope);
    expect(resolved.isolation).toBe("local");
    expect(resolved.providerPreferences?.codex).toEqual({
      model: "gpt-5.4",
      mode: "auto",
      thinkingByModel: { "gpt-5.3": "low", "gpt-5.4": "high" },
      options: { service_tier: "fast", web_search: true },
    });
  });

  it("persists and reloads per-project remembered hosts and ignores blank values", async () => {
    const storage = new FakeCreateAgentPreferenceStorage();
    const service = new CreateAgentPreferencesService(storage);

    const write = service.update((current) => {
      const ignored = mergeProjectHostPreference({
        preferences: current,
        projectViewKey: "   ",
        serverId: "host-a",
      });
      return mergeProjectHostPreference({
        preferences: ignored,
        projectViewKey: "git:github.com/org/repo",
        serverId: "host-remote",
      });
    });
    await storage.nextWrite();
    storage.finishOldestWrite();
    await write;

    expect(await new CreateAgentPreferencesService(storage).load()).toEqual({
      projectHosts: { "git:github.com/org/repo": "host-remote" },
    });
    expect(parseFormPreferences({ projectHosts: { "git:github.com/org/repo": "   " } })).toEqual(
      {},
    );
  });

  it("converts legacy Codex fast_mode inside scoped project preferences", () => {
    const key = projectPreferenceKey({ serverId: "host-a", projectId: "proj-a" });
    expect(
      parseFormPreferences({
        projectPreferences: {
          [key]: {
            provider: "codex",
            providerPreferences: { codex: { featureValues: { fast_mode: true } } },
          },
        },
      }),
    ).toEqual({
      projectPreferences: {
        [key]: {
          provider: "codex",
          providerPreferences: { codex: { options: { service_tier: "fast" } } },
        },
      },
    });
  });

  it("applies agent profile preferences into the current project scope without affecting other projects", () => {
    const projectA = { serverId: "host-a", projectId: "proj-a" };
    const projectB = { serverId: "host-a", projectId: "proj-b" };
    const initial = mergeCreateAgentSelectionPreferences({
      preferences: {},
      provider: "codex",
      scope: projectA,
      modelId: "gpt-5.4",
      modeId: "auto",
      thinkingOptionId: "high",
    });

    const updated = applyAgentProfilePreferences({
      preferences: initial,
      scope: projectB,
      previousProvider: "codex",
      previousProviderModeIds: ["auto"],
      provider: "claude",
      modelId: "claude-opus-4-6",
      modeId: "plan",
      thinkingOptionId: "max",
      options: {},
    });

    expect(resolveScopedFormPreferences(updated, projectA).provider).toBe("codex");
    expect(resolveScopedFormPreferences(updated, projectA).providerPreferences?.codex?.model).toBe(
      "gpt-5.4",
    );
    expect(resolveScopedFormPreferences(updated, projectB).provider).toBe("claude");
    expect(resolveScopedFormPreferences(updated, projectB).providerPreferences?.claude).toEqual({
      model: "claude-opus-4-6",
      mode: "plan",
      thinkingByModel: { "claude-opus-4-6": "max" },
      options: {},
    });
  });
});
