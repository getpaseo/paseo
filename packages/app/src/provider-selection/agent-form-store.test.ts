import { describe, expect, it } from "vitest";
import type { AgentModelDefinition, AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import type { MaterializedAgentProfile } from "@/agent-profiles";
import { openAgentForm, type AgentFormCatalog } from "./agent-form-store";
import type { AgentFormInputs } from "./resolve-agent-form";

function providerDef(
  id: string,
  defaultModeId: string,
  modeIds: string[] = [defaultModeId],
): AgentProviderDefinition {
  return {
    id,
    label: id,
    description: id,
    defaultModeId,
    modes: modeIds.map((modeId) => ({
      id: modeId,
      label: modeId,
      icon: "ShieldCheck",
      colorTier: "safe",
    })),
  };
}

const CLAUDE = providerDef("claude", "auto", ["auto", "plan"]);
const GEMINI = providerDef("gemini", "auto", ["auto", "full-access"]);

const CLAUDE_MODELS: AgentModelDefinition[] = [
  {
    provider: "claude",
    id: "haiku",
    label: "Haiku",
    isDefault: true,
    defaultThinkingOptionId: "medium",
    thinkingOptions: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium", isDefault: true },
    ],
  },
];

const GEMINI_MODELS: AgentModelDefinition[] = [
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
];

const DIRECTOR: MaterializedAgentProfile = {
  provider: "gemini",
  modelId: "gemini-neon",
  modeId: "full-access",
  thinkingOptionId: "high",
  options: { grounding: true },
  systemPrompt: "You are the director.",
};

function makeInputs(overrides: Partial<AgentFormInputs> = {}): AgentFormInputs {
  return {
    type: "INPUTS_CHANGED",
    serverId: "host-1",
    isVisible: true,
    isCreateFlow: true,
    isPreferencesLoading: false,
    hasSnapshot: true,
    initialValues: undefined,
    preferences: { provider: "claude", providerPreferences: { claude: { model: "haiku" } } },
    providerModelsByProvider: new Map<AgentProvider, AgentModelDefinition[] | null>([
      ["claude", CLAUDE_MODELS],
      ["gemini", null],
    ]),
    allowedProviderMap: new Map([
      ["claude", CLAUDE],
      ["gemini", GEMINI],
    ]),
    ...overrides,
  };
}

describe("openAgentForm pending profile lifecycle", () => {
  it("queues a profile before the first snapshot arrives and applies it once selectable", () => {
    let catalog: AgentFormCatalog = {
      hasSnapshot: false,
      selectableProviders: new Map(),
      resolvableProviders: new Map(),
      models: new Map(),
      providerPreferences: () => undefined,
    };
    const store = openAgentForm(() => catalog);
    store.syncInputs(
      makeInputs({
        hasSnapshot: false,
        providerModelsByProvider: new Map(),
        allowedProviderMap: new Map(),
      }),
    );

    expect(store.applyProfile(DIRECTOR)).toBeNull();
    expect(store.getState().pendingProfile).toEqual(DIRECTOR);

    catalog = {
      hasSnapshot: true,
      selectableProviders: new Map([
        ["claude", CLAUDE],
        ["gemini", GEMINI],
      ]),
      resolvableProviders: new Map([
        ["claude", CLAUDE],
        ["gemini", GEMINI],
      ]),
      models: new Map([
        ["claude", CLAUDE_MODELS],
        ["gemini", GEMINI_MODELS],
      ]),
      providerPreferences: () => undefined,
    };

    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const applied = store.syncInputs(
      makeInputs({
        providerModelsByProvider: new Map([
          ["claude", CLAUDE_MODELS],
          ["gemini", GEMINI_MODELS],
        ]),
      }),
    );

    expect(notifications).toBe(1);
    expect(applied).toMatchObject({
      profile: DIRECTOR,
      form: {
        provider: "gemini",
        model: "gemini-neon",
        modeId: "full-access",
        thinkingOptionId: "high",
        systemPrompt: "You are the director.",
      },
    });
    expect(store.getState().pendingProfile).toBeNull();
    expect(store.getState().resolution).toEqual({ status: "completed" });
  });

  it("clears pending profile when serverId or initialValues change", () => {
    const loadingCatalog: AgentFormCatalog = {
      hasSnapshot: true,
      selectableProviders: new Map([["claude", CLAUDE]]),
      resolvableProviders: new Map([
        ["claude", CLAUDE],
        ["gemini", GEMINI],
      ]),
      models: new Map([["claude", CLAUDE_MODELS]]),
      providerPreferences: () => undefined,
    };
    const readyCatalog: AgentFormCatalog = {
      hasSnapshot: true,
      selectableProviders: new Map([
        ["claude", CLAUDE],
        ["gemini", GEMINI],
      ]),
      resolvableProviders: new Map([
        ["claude", CLAUDE],
        ["gemini", GEMINI],
      ]),
      models: new Map([
        ["claude", CLAUDE_MODELS],
        ["gemini", GEMINI_MODELS],
      ]),
      providerPreferences: () => undefined,
    };

    for (const nextInputs of [
      makeInputs({ serverId: "host-2" }),
      makeInputs({ initialValues: { provider: "claude", model: "haiku" } }),
    ]) {
      let catalog = loadingCatalog;
      const store = openAgentForm(() => catalog);
      store.syncInputs(makeInputs());
      expect(store.applyProfile(DIRECTOR)).toBeNull();
      expect(store.getState().pendingProfile).toEqual(DIRECTOR);

      catalog = readyCatalog;
      const applied = store.syncInputs({
        ...nextInputs,
        providerModelsByProvider: new Map([
          ["claude", CLAUDE_MODELS],
          ["gemini", GEMINI_MODELS],
        ]),
      });

      expect(applied).toBeNull();
      expect(store.getState().pendingProfile).toBeNull();
      expect(store.getState().form.provider).toBe("claude");
    }
  });

  it("does not queue a profile for a provider already unavailable in the loaded snapshot", () => {
    const catalog: AgentFormCatalog = {
      hasSnapshot: true,
      selectableProviders: new Map([["claude", CLAUDE]]),
      resolvableProviders: new Map([["claude", CLAUDE]]),
      models: new Map([["claude", CLAUDE_MODELS]]),
      providerPreferences: () => undefined,
    };
    const store = openAgentForm(() => catalog);
    store.syncInputs(makeInputs({ allowedProviderMap: new Map([["claude", CLAUDE]]) }));

    expect(store.applyProfile(DIRECTOR)).toBeNull();
    expect(store.getState().pendingProfile).toBeNull();
  });

  it("keeps pending profile state isolated per store instance", () => {
    const catalog: AgentFormCatalog = {
      hasSnapshot: true,
      selectableProviders: new Map([["claude", CLAUDE]]),
      resolvableProviders: new Map([
        ["claude", CLAUDE],
        ["gemini", GEMINI],
      ]),
      models: new Map([["claude", CLAUDE_MODELS]]),
      providerPreferences: () => undefined,
    };
    const first = openAgentForm(() => catalog);
    const second = openAgentForm(() => catalog);
    first.syncInputs(makeInputs());
    second.syncInputs(makeInputs());

    first.applyProfile(DIRECTOR);

    expect(first.getState().pendingProfile).toEqual(DIRECTOR);
    expect(second.getState().pendingProfile).toBeNull();
  });
});
