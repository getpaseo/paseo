import { beforeEach, describe, expect, it } from "vitest";
import {
  clearStagedProviderSwitch,
  captureStagedProviderSwitch,
  settleStagedProviderSwitch,
  toStagedProviderSwitch,
  useStagedProviderSwitchStore,
} from "./index";

describe("staged provider switch store", () => {
  beforeEach(() => {
    useStagedProviderSwitchStore.setState({ stagedByKey: new Map() });
  });

  it("restores a queued switch with explicit options but omits an old reset", () => {
    const store = useStagedProviderSwitchStore.getState();
    const restored = toStagedProviderSwitch({
      provider: "codex",
      providerOptions: { sandbox_mode: null, web_search: "cached", plan_mode: false },
    });
    store.stage("srv", "chat", restored);

    expect(captureStagedProviderSwitch("srv", "chat")?.snapshot.providerOptions).toEqual({
      web_search: "cached",
      plan_mode: false,
    });
  });

  it("keeps an explicit profile and subsequent edits when a previous target replies late", () => {
    const store = useStagedProviderSwitchStore.getState();
    const selection = { model: null, modeId: null, thinkingOptionId: null };
    const previous = store.stage("srv", "chat", {
      ...selection,
      provider: "claude",
      remembered: { fast_mode: true },
    });
    const target = store.stage("srv", "chat", {
      ...selection,
      provider: "codex",
      providerOptions: { sandbox_mode: "workspace-write", plan_mode: true },
    });
    target.setOption("plan_mode", false);
    previous.applyResolved({
      provider: "claude",
      requestKey: "claude",
      controls: [{ type: "toggle", key: "fast_mode", label: "Fast" }],
      options: {},
    });
    expect(captureStagedProviderSwitch("srv", "chat")?.snapshot.providerOptions).toEqual({
      sandbox_mode: "workspace-write",
      plan_mode: false,
    });
  });

  it("does not mistake controls arriving after send for a new selection", () => {
    const store = useStagedProviderSwitchStore.getState();
    const model = store.stage("srv", "chat", {
      provider: "codex",
      model: null,
      modeId: "full-access",
      thinkingOptionId: null,
      remembered: { sandbox_mode: null, plan_mode: true },
    });
    const sent = captureStagedProviderSwitch("srv", "chat")!;
    expect(sent.snapshot.providerOptions).toEqual({});
    model.applyResolved({
      provider: "codex",
      requestKey: "codex",
      controls: [{ type: "toggle", key: "plan_mode", label: "Plan" }],
      options: {},
    });
    settleStagedProviderSwitch("srv", "chat", sent);
    expect(captureStagedProviderSwitch("srv", "chat")).toBeNull();
  });

  it("stages, patches, and clears per server and agent", () => {
    const store = useStagedProviderSwitchStore.getState();
    store.stage("srv-1", "agent-1", {
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      modeId: "auto",
      providerOptions: { fast_mode: true },
    });
    store.stage("srv-1", "agent-2", {
      provider: "opencode",
      model: null,
      thinkingOptionId: null,
      modeId: null,
      providerOptions: {},
    });

    expect(captureStagedProviderSwitch("srv-1", "agent-1")?.snapshot).toEqual({
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      modeId: "auto",
      providerOptions: { fast_mode: true },
    });

    store.patch("srv-1", "agent-1", { thinkingOptionId: "medium" });
    expect(captureStagedProviderSwitch("srv-1", "agent-1")?.snapshot.thinkingOptionId).toBe(
      "medium",
    );

    clearStagedProviderSwitch("srv-1", "agent-1");
    expect(captureStagedProviderSwitch("srv-1", "agent-1")).toBeNull();
    expect(captureStagedProviderSwitch("srv-1", "agent-2")?.snapshot.provider).toBe("opencode");

    store.clearForServer("srv-1");
    expect(captureStagedProviderSwitch("srv-1", "agent-2")).toBeNull();
  });

  it("settles only the draft that was sent and preserves any newer selection or edit", () => {
    const store = useStagedProviderSwitchStore.getState();
    store.stage("srv-1", "agent-1", {
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: {},
    });
    const sentDraft = captureStagedProviderSwitch("srv-1", "agent-1")!;

    // User chooses Copilot before Codex reply returns -> settling Codex draft preserves Copilot.
    store.stage("srv-1", "agent-1", {
      provider: "copilot",
      model: "gpt-5",
      thinkingOptionId: null,
      modeId: null,
      providerOptions: {},
    });
    settleStagedProviderSwitch("srv-1", "agent-1", sentDraft);
    const copilotDraft = captureStagedProviderSwitch("srv-1", "agent-1")!;
    expect(copilotDraft.snapshot.provider).toBe("copilot");

    // Patching the draft also produces a newer revision that settling the older reference preserves.
    store.patch("srv-1", "agent-1", { thinkingOptionId: "high" });
    settleStagedProviderSwitch("srv-1", "agent-1", copilotDraft);
    const patchedCopilot = captureStagedProviderSwitch("srv-1", "agent-1")!;
    expect(patchedCopilot.snapshot.thinkingOptionId).toBe("high");

    // Settling the current draft clears it cleanly.
    settleStagedProviderSwitch("srv-1", "agent-1", patchedCopilot);
    expect(captureStagedProviderSwitch("srv-1", "agent-1")).toBeNull();
  });
});
