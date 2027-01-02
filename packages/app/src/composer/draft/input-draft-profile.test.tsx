/**
 * @vitest-environment jsdom
 */
import type { AgentOptionControl, ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { act, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { MaterializedAgentProfile } from "@/agent-profiles";
import { createAgentPreferencesService } from "@/create-agent-preferences/service";
import { queryClient } from "@/data/query-client";
import { providersSnapshotQueryKey } from "@/hooks/use-providers-snapshot";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useAgentInputDraft } from "./input-draft";

const SERVER_ID = "srv-draft-profile-pending";
const CWD = "/repo";

const WEB_SEARCH_CONTROL: AgentOptionControl = {
  type: "toggle",
  key: "web_search",
  label: "Web search",
};

const CLAUDE_READY: ProviderSnapshotEntry = {
  provider: "claude",
  label: "Claude",
  status: "ready",
  enabled: true,
  defaultModeId: "auto",
  modes: [
    { id: "auto", label: "Auto mode" },
    { id: "plan", label: "Plan" },
  ],
  models: [
    {
      provider: "claude",
      id: "haiku-5.5",
      label: "Haiku 5.5",
      isDefault: true,
      defaultThinkingOptionId: "medium",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
    {
      provider: "claude",
      id: "opus-5.5",
      label: "Opus 5.5",
      defaultThinkingOptionId: "high",
      thinkingOptions: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
      ],
    },
  ],
};

const CODEX_LOADING: ProviderSnapshotEntry = {
  provider: "codex",
  label: "Codex",
  status: "loading",
  enabled: true,
};

const CODEX_READY: ProviderSnapshotEntry = {
  provider: "codex",
  label: "Codex",
  status: "ready",
  enabled: true,
  defaultModeId: "auto",
  modes: [
    { id: "auto", label: "Auto" },
    { id: "full-access", label: "Full access" },
  ],
  models: [
    {
      provider: "codex",
      id: "gpt-5.4",
      label: "GPT-5.4",
      isDefault: true,
      defaultThinkingOptionId: "high",
      thinkingOptions: [
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
      ],
    },
  ],
};

const GEMINI_LOADING: ProviderSnapshotEntry = {
  provider: "gemini",
  label: "Gemini",
  status: "loading",
  enabled: true,
};

const GEMINI_READY: ProviderSnapshotEntry = {
  provider: "gemini",
  label: "Gemini",
  status: "ready",
  enabled: true,
  defaultModeId: "auto",
  modes: [
    { id: "auto", label: "Auto" },
    { id: "full-access", label: "Full access" },
  ],
  models: [
    {
      provider: "gemini",
      id: "gemini-neon",
      label: "Gemini Neon",
      isDefault: true,
      defaultThinkingOptionId: "medium",
      thinkingOptions: [
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
  ],
};

const DIRECTOR_PROFILE: MaterializedAgentProfile = {
  profileId: "director",
  provider: "gemini",
  modelId: "gemini-neon",
  modeId: "full-access",
  thinkingOptionId: "high",
  options: { grounding: true },
  systemPrompt: "You are the director.",
};

const CLAUDE_PLAN_PROFILE: MaterializedAgentProfile = {
  profileId: "claude-plan",
  provider: "claude",
  modelId: "opus-5.5",
  modeId: "plan",
  thinkingOptionId: "high",
  options: { web_search: true },
  systemPrompt: "Plan before editing.",
};

const CODEX_PROFILE: MaterializedAgentProfile = {
  profileId: "codex-fast",
  provider: "codex",
  modelId: "gpt-5.4",
  modeId: "full-access",
  thinkingOptionId: "high",
  options: { service_tier: "fast" },
  systemPrompt: "Be concise.",
};

function snapshotPayload(entries: ProviderSnapshotEntry[]) {
  return {
    entries,
    generatedAt: "2027-01-02T00:00:00.000Z",
    requestId: "snap",
  };
}

function providerEntry(
  entries: ProviderSnapshotEntry[] | undefined,
  provider: string,
): ProviderSnapshotEntry | undefined {
  return entries?.find((entry) => entry.provider === provider);
}

function publishSnapshot(serverId: string, entries: ProviderSnapshotEntry[]) {
  act(() => {
    queryClient.setQueryData(providersSnapshotQueryKey(serverId, CWD), snapshotPayload(entries));
  });
}

async function setupDraft(input: {
  serverId?: string;
  initialEntries: ProviderSnapshotEntry[];
  isVisible?: boolean;
}) {
  const serverId = input.serverId ?? SERVER_ID;
  let currentEntries = input.initialEntries;
  const connection = await connectReconnectingHost({
    serverId,
    features: { providersSnapshot: true },
    answers: {
      getProvidersSnapshot: async () => snapshotPayload(currentEntries),
      listProviderControls: async (draftConfig) => ({
        provider: draftConfig.provider,
        controls: draftConfig.provider === "claude" ? [WEB_SEARCH_CONTROL] : [],
        options: draftConfig.providerOptions ?? {},
        error: null,
        fetchedAt: "2027-01-02T00:00:00.000Z",
        requestId: "controls",
      }),
    },
  });

  let props = {
    serverId: serverId as string | null,
    isVisible: input.isVisible ?? true,
  };

  const view = connection.render(() =>
    useAgentInputDraft({
      draftKey: `draft:pending-profile:${serverId}`,
      composer: {
        initialServerId: props.serverId,
        lockedWorkingDir: CWD,
        isVisible: props.isVisible,
      },
    }),
  );

  await waitFor(() => expect(view.result.current.composerState).not.toBeNull());

  return {
    view,
    setEntries(entries: ProviderSnapshotEntry[]) {
      currentEntries = entries;
      publishSnapshot(serverId, entries);
    },
    setProps(next: Partial<typeof props>) {
      props = { ...props, ...next };
      act(() => view.rerender());
    },
  };
}

beforeEach(async () => {
  await createAgentPreferencesService.update(() => ({}));
  queryClient.clear();
});

describe("pending agent profile selection in draft composer", () => {
  it("applies the full profile (including features and systemPrompt) once its loading provider becomes selectable without clobbering current options", async () => {
    await createAgentPreferencesService.update(() => ({
      provider: "claude",
      providerPreferences: { claude: { model: "haiku-5.5", mode: "auto" } },
    }));

    const { view, setEntries } = await setupDraft({
      serverId: "srv-pending-full",
      initialEntries: [CLAUDE_READY, GEMINI_LOADING],
    });

    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "claude",
        selectedModel: "haiku-5.5",
        selectedMode: "auto",
      }),
    );

    // Toggle an option on the active provider before picking the loading profile.
    act(() => {
      view.result.current.composerState!.agentControls.onSetOption("web_search", true);
    });
    expect(view.result.current.composerState!.providerOptions).toEqual({ web_search: true });

    // Pick Director while Gemini is still loading.
    act(() => {
      view.result.current.composerState!.agentControls.onApplyAgentProfile(DIRECTOR_PROFILE);
    });

    // While Gemini is still loading, Claude's selection and options stay intact.
    expect(view.result.current.composerState).toMatchObject({
      selectedProvider: "claude",
      selectedModel: "haiku-5.5",
      selectedSystemPrompt: "",
      providerOptions: { web_search: true },
    });

    // Gemini finishes loading and becomes ready.
    setEntries([CLAUDE_READY, GEMINI_READY]);

    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "gemini",
        selectedModel: "gemini-neon",
        selectedMode: "full-access",
        selectedThinkingOptionId: "high",
        selectedProfileId: "director",
        selectedSystemPrompt: "You are the director.",
        providerOptions: { grounding: true },
        isModelLoading: false,
      }),
    );

    expect(view.result.current.composerState!.commandDraft).toEqual({
      status: "ready",
      config: {
        provider: "gemini",
        cwd: CWD,
        modeId: "full-access",
        model: "gemini-neon",
        thinkingOptionId: "high",
        providerOptions: { grounding: true },
      },
    });

    await waitFor(async () => {
      const persisted = await createAgentPreferencesService.load();
      expect(persisted.provider).toBe("gemini");
      expect(persisted.providerPreferences?.gemini).toEqual({
        model: "gemini-neon",
        mode: "full-access",
        thinkingByModel: { "gemini-neon": "high" },
        options: { grounding: true },
      });
    });
  });

  it("applies the profile's systemPrompt and features even when the draft already remembers the same provider and model", async () => {
    await createAgentPreferencesService.update(() => ({
      provider: "gemini",
      providerPreferences: { gemini: { model: "gemini-neon", mode: "auto" } },
    }));

    const { view, setEntries } = await setupDraft({
      serverId: "srv-pending-same-model",
      initialEntries: [CLAUDE_READY, GEMINI_LOADING],
    });

    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "gemini",
        selectedModel: "gemini-neon",
        selectedSystemPrompt: "",
      }),
    );

    act(() => {
      view.result.current.composerState!.agentControls.onApplyAgentProfile(DIRECTOR_PROFILE);
    });

    setEntries([CLAUDE_READY, GEMINI_READY]);

    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "gemini",
        selectedModel: "gemini-neon",
        selectedMode: "full-access",
        selectedThinkingOptionId: "high",
        selectedProfileId: "director",
        selectedSystemPrompt: "You are the director.",
        providerOptions: { grounding: true },
        isModelLoading: false,
      }),
    );
  });

  it("completes loading when a pending profile becomes ready even if an unrelated remembered provider is still loading", async () => {
    await createAgentPreferencesService.update(() => ({
      provider: "codex",
      providerPreferences: { codex: { model: "gpt-5.4" } },
    }));

    const { view, setEntries } = await setupDraft({
      serverId: "srv-pending-unrelated-loading",
      initialEntries: [CODEX_LOADING, GEMINI_LOADING],
    });

    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "codex",
        isModelLoading: true,
      }),
    );

    act(() => {
      view.result.current.composerState!.agentControls.onApplyAgentProfile(DIRECTOR_PROFILE);
    });

    setEntries([CODEX_LOADING, GEMINI_READY]);

    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "gemini",
        selectedModel: "gemini-neon",
        selectedMode: "full-access",
        selectedThinkingOptionId: "high",
        selectedProfileId: "director",
        selectedSystemPrompt: "You are the director.",
        providerOptions: { grounding: true },
        isModelLoading: false,
      }),
    );
  });

  const overrideScenarios: Array<{
    name: string;
    needsToolbarControls?: boolean;
    run: (composer: NonNullable<ReturnType<typeof useAgentInputDraft>["composerState"]>) => void;
    expectState: Record<string, unknown>;
  }> = [
    {
      name: "thinking option",
      run: (c) => c.setThinkingOptionFromUser("low"),
      expectState: {
        selectedProvider: "claude",
        selectedThinkingOptionId: "low",
        selectedSystemPrompt: "",
      },
    },
    {
      name: "toolbar option control toggle",
      needsToolbarControls: true,
      run: (c) => c.agentControls.optionControls!.onSetOption("web_search", true),
      expectState: {
        selectedProvider: "claude",
        providerOptions: { web_search: true },
        selectedSystemPrompt: "",
      },
    },
    {
      name: "agentControls feature option toggle",
      run: (c) => c.agentControls.onSetOption("web_search", true),
      expectState: {
        selectedProvider: "claude",
        providerOptions: { web_search: true },
        selectedSystemPrompt: "",
      },
    },
    {
      name: "model choice",
      run: (c) => c.setModelFromUser("opus-5.5"),
      expectState: {
        selectedProvider: "claude",
        selectedModel: "opus-5.5",
        selectedSystemPrompt: "",
      },
    },
    {
      name: "mode choice",
      run: (c) => c.setModeFromUser("plan"),
      expectState: {
        selectedProvider: "claude",
        selectedMode: "plan",
        selectedSystemPrompt: "",
      },
    },
    {
      name: "provider and model choice",
      run: (c) => c.setProviderAndModelFromUser("codex", "gpt-5.4"),
      expectState: {
        selectedProvider: "codex",
        selectedModel: "gpt-5.4",
        selectedSystemPrompt: "",
      },
    },
    {
      name: "ready profile choice",
      run: (c) => c.agentControls.onApplyAgentProfile(CLAUDE_PLAN_PROFILE),
      expectState: {
        selectedProvider: "claude",
        selectedModel: "opus-5.5",
        selectedMode: "plan",
        selectedSystemPrompt: "Plan before editing.",
        providerOptions: { web_search: true },
      },
    },
    {
      name: "clear provider choice",
      run: (c) => c.clearProviderSelectionFromUser(),
      expectState: {
        selectedProvider: null,
        selectedModel: "",
        selectedSystemPrompt: "",
      },
    },
  ];

  it.each(overrideScenarios)(
    "does not clobber a newer explicit $name made before loading finishes",
    async ({ name, needsToolbarControls, run, expectState }) => {
      await createAgentPreferencesService.update(() => ({
        provider: "claude",
        providerPreferences: { claude: { model: "haiku-5.5", mode: "auto" } },
      }));

      const { view, setEntries } = await setupDraft({
        serverId: `srv-override-${name.replace(/\s+/g, "-")}`,
        initialEntries: [CLAUDE_READY, CODEX_READY, GEMINI_LOADING],
      });

      await waitFor(() =>
        expect(view.result.current.composerState).toMatchObject({
          selectedProvider: "claude",
          selectedModel: "haiku-5.5",
        }),
      );
      if (needsToolbarControls) {
        await waitFor(() =>
          expect(view.result.current.composerState!.agentControls.optionControls).toBeDefined(),
        );
      }

      act(() => {
        view.result.current.composerState!.agentControls.onApplyAgentProfile(DIRECTOR_PROFILE);
      });
      act(() => {
        run(view.result.current.composerState!);
      });

      setEntries([CLAUDE_READY, CODEX_READY, GEMINI_READY]);

      await waitFor(() =>
        expect(
          providerEntry(view.result.current.composerState!.allProviderEntries, "gemini")?.status,
        ).toBe("ready"),
      );
      expect(view.result.current.composerState).toMatchObject(expectState);
    },
  );

  it("lets a second pending profile replace an earlier pending profile", async () => {
    await createAgentPreferencesService.update(() => ({
      provider: "claude",
      providerPreferences: { claude: { model: "haiku-5.5", mode: "auto" } },
    }));

    const { view, setEntries } = await setupDraft({
      serverId: "srv-pending-replace",
      initialEntries: [CLAUDE_READY, GEMINI_LOADING, CODEX_LOADING],
    });

    await waitFor(() => expect(view.result.current.composerState!.selectedProvider).toBe("claude"));

    act(() => {
      view.result.current.composerState!.agentControls.onApplyAgentProfile(DIRECTOR_PROFILE);
      view.result.current.composerState!.agentControls.onApplyAgentProfile(CODEX_PROFILE);
    });

    // Gemini finishes first: must NOT apply because Codex replaced it.
    setEntries([CLAUDE_READY, GEMINI_READY, CODEX_LOADING]);
    await waitFor(() =>
      expect(
        providerEntry(view.result.current.composerState!.allProviderEntries, "gemini")?.status,
      ).toBe("ready"),
    );
    expect(view.result.current.composerState!.selectedProvider).toBe("claude");

    // Codex finishes next: applies Codex profile in full.
    setEntries([CLAUDE_READY, GEMINI_READY, CODEX_READY]);
    await waitFor(() =>
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "codex",
        selectedModel: "gpt-5.4",
        selectedMode: "full-access",
        selectedThinkingOptionId: "high",
        selectedSystemPrompt: "Be concise.",
        providerOptions: { service_tier: "fast" },
      }),
    );
  });

  const cleanupScenarios: Array<{
    name: string;
    failedEntry: ProviderSnapshotEntry | null;
    expectCleared: (entry: ProviderSnapshotEntry | undefined) => void;
  }> = [
    {
      name: "error",
      failedEntry: { provider: "gemini", label: "Gemini", status: "error", enabled: true },
      expectCleared: (entry) => expect(entry?.status).toBe("error"),
    },
    {
      name: "unavailable",
      failedEntry: { provider: "gemini", label: "Gemini", status: "unavailable", enabled: true },
      expectCleared: (entry) => expect(entry?.status).toBe("unavailable"),
    },
    {
      name: "disabled while loading",
      failedEntry: { provider: "gemini", label: "Gemini", status: "loading", enabled: false },
      expectCleared: (entry) => expect(entry?.enabled).toBe(false),
    },
    {
      name: "removed from snapshot",
      failedEntry: null,
      expectCleared: (entry) => expect(entry).toBeUndefined(),
    },
  ];

  it.each(cleanupScenarios)(
    "clears pending profile when the provider becomes $name",
    async ({ name, failedEntry, expectCleared }) => {
      await createAgentPreferencesService.update(() => ({
        provider: "claude",
        providerPreferences: { claude: { model: "haiku-5.5", mode: "auto" } },
      }));

      const { view, setEntries } = await setupDraft({
        serverId: `srv-cleanup-${name.replace(/\s+/g, "-")}`,
        initialEntries: [CLAUDE_READY, GEMINI_LOADING],
      });

      await waitFor(() =>
        expect(view.result.current.composerState!.selectedProvider).toBe("claude"),
      );

      act(() => {
        view.result.current.composerState!.agentControls.onApplyAgentProfile(DIRECTOR_PROFILE);
      });

      setEntries(failedEntry ? [CLAUDE_READY, failedEntry] : [CLAUDE_READY]);
      await waitFor(() =>
        expectCleared(
          providerEntry(view.result.current.composerState!.allProviderEntries, "gemini"),
        ),
      );

      // Even if the provider later becomes ready (e.g. after manual retry), stale pending profile must not hijack.
      setEntries([CLAUDE_READY, GEMINI_READY]);
      await waitFor(() =>
        expect(
          providerEntry(view.result.current.composerState!.allProviderEntries, "gemini")?.status,
        ).toBe("ready"),
      );
      expect(view.result.current.composerState).toMatchObject({
        selectedProvider: "claude",
        selectedModel: "haiku-5.5",
        selectedSystemPrompt: "",
      });
    },
  );

  it("clears pending profile when the form closes so it does not leak into later opens", async () => {
    await createAgentPreferencesService.update(() => ({
      provider: "claude",
      providerPreferences: { claude: { model: "haiku-5.5", mode: "auto" } },
    }));

    const reopened = await setupDraft({
      serverId: "srv-cleanup-reopen",
      initialEntries: [CLAUDE_READY, GEMINI_LOADING],
    });
    await waitFor(() =>
      expect(reopened.view.result.current.composerState!.selectedProvider).toBe("claude"),
    );

    act(() => {
      reopened.view.result.current.composerState!.agentControls.onApplyAgentProfile(
        DIRECTOR_PROFILE,
      );
    });
    reopened.setProps({ isVisible: false });
    reopened.setEntries([CLAUDE_READY, GEMINI_READY]);
    reopened.setProps({ isVisible: true });

    await waitFor(() =>
      expect(
        providerEntry(reopened.view.result.current.composerState!.allProviderEntries, "gemini")
          ?.status,
      ).toBe("ready"),
    );
    expect(reopened.view.result.current.composerState).toMatchObject({
      selectedProvider: "claude",
      selectedModel: "haiku-5.5",
      selectedSystemPrompt: "",
    });
  });
});
