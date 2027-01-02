import { describe, expect, it } from "vitest";
import type { AgentModelDefinition, AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import type { MaterializedAgentProfile } from "@/agent-profiles";
import { openAgentForm, type AgentFormCatalog, type AgentFormSyncInputs } from "./agent-form-store";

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
  profileId: "director",
  provider: "gemini",
  modelId: "gemini-neon",
  modeId: "full-access",
  thinkingOptionId: "high",
  options: { grounding: true },
  systemPrompt: "You are the director.",
};

const LOADING_CATALOG: AgentFormCatalog = {
  hasSnapshot: true,
  selectableProviders: new Map([["claude", CLAUDE]]),
  resolvableProviders: new Map([
    ["claude", CLAUDE],
    ["gemini", GEMINI],
  ]),
  models: new Map([["claude", CLAUDE_MODELS]]),
  providerModelsByProvider: new Map<AgentProvider, AgentModelDefinition[] | null>([
    ["claude", CLAUDE_MODELS],
    ["gemini", null],
  ]),
  providerPreferences: () => undefined,
};

const READY_CATALOG: AgentFormCatalog = {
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
  providerModelsByProvider: new Map<AgentProvider, AgentModelDefinition[] | null>([
    ["claude", CLAUDE_MODELS],
    ["gemini", GEMINI_MODELS],
  ]),
  providerPreferences: () => undefined,
};

function makeInputs(overrides: Partial<AgentFormSyncInputs> = {}): AgentFormSyncInputs {
  return {
    serverId: "host-1",
    isVisible: true,
    isCreateFlow: true,
    isPreferencesLoading: false,
    initialValues: undefined,
    preferences: { provider: "claude", providerPreferences: { claude: { model: "haiku" } } },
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
      providerModelsByProvider: new Map(),
      providerPreferences: () => undefined,
    };
    const store = openAgentForm(() => catalog);
    store.syncInputs(makeInputs());

    expect(store.applyProfile(DIRECTOR)).toBeNull();
    expect(store.getState().pendingProfile).toEqual(DIRECTOR);

    catalog = READY_CATALOG;

    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const applied = store.syncInputs(makeInputs());

    expect(notifications).toBe(1);
    expect(applied).toMatchObject({
      profile: DIRECTOR,
      form: {
        provider: "gemini",
        model: "gemini-neon",
        modeId: "full-access",
        thinkingOptionId: "high",
        profileId: "director",
        systemPrompt: "You are the director.",
      },
    });
    expect(store.getState().pendingProfile).toBeNull();
    expect(store.getState().resolution).toEqual({ status: "completed" });
  });

  it.each([
    ["serverId", makeInputs({ serverId: "host-2" })],
    ["initialValues", makeInputs({ initialValues: { provider: "claude", model: "haiku" } })],
  ])("clears pending profile when %s changes", (_label, nextInputs) => {
    let catalog = LOADING_CATALOG;
    const store = openAgentForm(() => catalog);
    store.syncInputs(makeInputs());
    expect(store.applyProfile(DIRECTOR)).toBeNull();
    expect(store.getState().pendingProfile).toEqual(DIRECTOR);

    catalog = READY_CATALOG;
    const applied = store.syncInputs(nextInputs);

    expect(applied).toBeNull();
    expect(store.getState().pendingProfile).toBeNull();
    expect(store.getState().form.provider).toBe("claude");
  });

  it("does not queue a profile for a provider already unavailable in the loaded snapshot", () => {
    const catalog: AgentFormCatalog = {
      hasSnapshot: true,
      selectableProviders: new Map([["claude", CLAUDE]]),
      resolvableProviders: new Map([["claude", CLAUDE]]),
      models: new Map([["claude", CLAUDE_MODELS]]),
      providerModelsByProvider: new Map([["claude", CLAUDE_MODELS]]),
      providerPreferences: () => undefined,
    };
    const store = openAgentForm(() => catalog);
    store.syncInputs(makeInputs());

    expect(store.applyProfile(DIRECTOR)).toBeNull();
    expect(store.getState().pendingProfile).toBeNull();
  });

  it("keeps pending profile state isolated per store instance", () => {
    const first = openAgentForm(() => LOADING_CATALOG);
    const second = openAgentForm(() => LOADING_CATALOG);
    first.syncInputs(makeInputs());
    second.syncInputs(makeInputs());

    first.applyProfile(DIRECTOR);

    expect(first.getState().pendingProfile).toEqual(DIRECTOR);
    expect(second.getState().pendingProfile).toBeNull();
  });
});
