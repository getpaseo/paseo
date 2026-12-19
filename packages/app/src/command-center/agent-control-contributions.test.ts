import { describe, expect, it } from "vitest";
import type {
  AgentMode,
  AgentOptionControl,
  AgentSelectOption,
} from "@getpaseo/protocol/agent-types";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import type { CommandCenterContribution } from "./contributions";
import {
  buildAgentControlContributions,
  type AgentControlContributionSource,
} from "./agent-control-contributions";

function TestIcon() {
  return null;
}

const LABELS: AgentControlContributionSource["labels"] = {
  section: "Agent",
  switchModel: "Switch model",
  modelPlaceholder: "Search models...",
  applyProfile: "Apply profile",
  profilePlaceholder: "Search profiles...",
  profile: "Profile",
  model: "Model",
  thinking: "Thinking",
  mode: "Mode",
  planMode: "Plan mode",
  fast: "Fast",
  on: "On",
  off: "Off",
  profileKeywords: "profile preset",
  modelKeywords: "model switch",
  thinkingKeywords: "reasoning effort",
  modeKeywords: "access permission",
  planKeywords: "plan planning",
  fastKeywords: "fast speed",
};

const ICONS: AgentControlContributionSource["icons"] = {
  model: TestIcon,
  profiles: TestIcon,
  profile: () => TestIcon,
  provider: () => TestIcon,
  thinking: TestIcon,
  planMode: TestIcon,
  mode: () => TestIcon,
  control: () => TestIcon,
};

function provider(input: {
  id: string;
  label: string;
  state?: "models" | "error";
}): ProviderSelectorProvider {
  if (input.state === "error") {
    return {
      id: input.id,
      label: input.label,
      modelSelection: { kind: "error", message: "Unavailable" },
    };
  }
  return {
    id: input.id,
    label: input.label,
    modelSelection: {
      kind: "models",
      rows: [
        {
          favoriteKey: `${input.id}:shared`,
          provider: input.id,
          providerLabel: input.label,
          modelId: "shared",
          modelLabel: `${input.label} model`,
          description: undefined,
        },
      ],
    },
  };
}

function toggleControl(key: string, icon?: string): AgentOptionControl {
  return { type: "toggle", key, label: key, icon };
}

function makeSource(
  overrides: {
    provider?: string | null;
    models?: Partial<AgentControlContributionSource["models"]>;
    thinking?: Partial<AgentControlContributionSource["thinking"]>;
    modes?: Partial<NonNullable<AgentControlContributionSource["modes"]>>;
    optionControls?: Partial<AgentControlContributionSource["optionControls"]>;
  } = {},
): AgentControlContributionSource {
  return {
    serverId: "host",
    ownerKey: "agent",
    provider: overrides.provider === undefined ? "claude" : overrides.provider,
    labels: LABELS,
    icons: ICONS,
    models: {
      providers: [],
      selectedProvider: null,
      selectedModelId: null,
      select: () => undefined,
      ...overrides.models,
    },
    thinking: {
      options: [],
      selectedId: null,
      select: () => undefined,
      ...overrides.thinking,
    },
    modes: {
      options: [],
      selectedId: null,
      defaultModeId: null,
      select: () => undefined,
      ...overrides.modes,
    },
    optionControls: {
      controls: [],
      options: {},
      onSetOption: () => undefined,
      ...overrides.optionControls,
    },
  };
}

function selected(contribution: CommandCenterContribution): boolean {
  return contribution.presentation.kind === "choice" ? contribution.presentation.selected : false;
}

const THINKING_OPTIONS: AgentSelectOption[] = [
  { id: "low", label: "Low" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
];

const CLAUDE_MODES: AgentMode[] = [
  { id: "plan", label: "Plan Mode" },
  { id: "default", label: "Always Ask" },
  { id: "acceptEdits", label: "Accept File Edits" },
];

describe("Command Center agent-control contributions", () => {
  it("groups profiles into an Apply profile sub-list so profile names do not pollute top-level search", () => {
    const applied: string[] = [];
    const contributions = buildAgentControlContributions({
      ...makeSource({ provider: null }),
      profiles: {
        rows: [
          {
            id: "reviewer",
            name: "Reviewer",
            summary: "Claude Code · Opus 5 · Plan",
            icon: "eye",
            color: "blue",
          },
        ],
        apply: (profileId) => {
          applied.push(profileId);
        },
      },
    });

    expect(contributions).toHaveLength(1);
    const trigger = contributions[0];
    expect(trigger).toMatchObject({
      id: "apply-profile",
      group: "agent",
      groupRank: -0.5,
      visibility: "always",
      presentation: {
        kind: "action",
        title: "Apply profile",
        sectionTitle: "Agent",
        testId: "command-center-apply-profile",
      },
    });
    expect(trigger.sublist?.kind).toBe("items");
    if (trigger.sublist?.kind !== "items") return;
    expect(trigger.sublist.title).toBe("Apply profile");
    expect(trigger.sublist.placeholder).toBe("Search profiles...");
    expect(trigger.sublist.items).toHaveLength(1);
    expect(trigger.sublist.items[0]).toMatchObject({
      id: "profiles:reviewer",
      keywords: ["Claude Code · Opus 5 · Plan"],
      presentation: {
        kind: "action",
        title: "Reviewer",
        subtitle: "Claude Code · Opus 5 · Plan",
        testId: "command-center-profile-host:agent:reviewer",
      },
    });
    trigger.sublist.items[0].run?.();
    trigger.sublist.items[0].run?.();
    expect(applied).toEqual(["reviewer", "reviewer"]);
  });

  it("marks the active profile as selected while keeping it runnable to reset drifted settings", () => {
    const applied: string[] = [];
    const contributions = buildAgentControlContributions({
      ...makeSource({ provider: null }),
      profiles: {
        activeProfileId: "reviewer",
        rows: [
          {
            id: "reviewer",
            name: "Reviewer",
            summary: "Claude Code · Opus 5 · Plan",
            icon: "eye",
            color: "blue",
          },
          {
            id: "developer",
            name: "Developer",
            summary: "Claude Code · Opus 5 · Bypass",
            icon: "code",
            color: "green",
          },
        ],
        apply: (profileId) => {
          applied.push(profileId);
        },
      },
    });

    const trigger = contributions[0];
    expect(trigger.presentation).toMatchObject({
      kind: "action",
      title: "Apply profile",
      value: "Reviewer",
    });
    expect(trigger.sublist?.kind).toBe("items");
    if (trigger.sublist?.kind !== "items") return;
    expect(trigger.sublist.items[0].presentation).toMatchObject({
      kind: "action",
      title: "Reviewer",
      selected: true,
    });
    expect(trigger.sublist.items[1].presentation).toMatchObject({
      kind: "action",
      title: "Developer",
      selected: false,
    });
    // Pressing the already-active profile still invokes apply so drifted settings can be reset.
    trigger.sublist.items[0].run?.();
    expect(applied).toEqual(["reviewer"]);
  });

  it("omits mode-derived choices when no mode control is available", () => {
    const contributions = buildAgentControlContributions({
      ...makeSource({
        models: { providers: [provider({ id: "claude", label: "Claude" })] },
        optionControls: { controls: [toggleControl("plan_mode")], options: { plan_mode: true } },
      }),
      modes: undefined,
    });

    const ids = contributions.map((contribution) => contribution.id);
    const groups = contributions.map((contribution) => contribution.group);
    expect(ids).toContain("switch-model");
    expect(groups).toContain("plan-mode");
    expect(groups).not.toContain("modes");
  });

  it("puts cross-provider models in a Switch model sub-list and skips unavailable or empty models", () => {
    const selections: string[] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        provider: null,
        models: {
          providers: [
            provider({ id: "claude", label: "Claude" }),
            provider({ id: "codex", label: "Codex" }),
            provider({ id: "unavailable", label: "Unavailable", state: "error" }),
            {
              id: "empty",
              label: "Empty",
              modelSelection: {
                kind: "models",
                rows: [
                  {
                    favoriteKey: "empty:",
                    provider: "empty",
                    providerLabel: "Empty",
                    modelId: "",
                    modelLabel: "Default",
                    description: undefined,
                  },
                ],
              },
            },
          ],
          selectedProvider: "codex",
          selectedModelId: "shared",
          select: (selectedProvider, modelId) => {
            selections.push(`${selectedProvider}:${modelId}`);
          },
        },
      }),
    );

    // Top-level emits a single Switch model action with the current model displayed, never raw model rows.
    expect(contributions).toHaveLength(1);
    const trigger = contributions[0];
    expect(trigger).toMatchObject({
      id: "switch-model",
      group: "agent",
      visibility: "always",
      presentation: {
        kind: "action",
        title: "Switch model",
        value: "Codex model",
        sectionTitle: "Agent",
        testId: "command-center-switch-model",
      },
    });
    expect(trigger.sublist?.kind).toBe("items");
    if (trigger.sublist?.kind !== "items") return;
    expect(trigger.sublist.title).toBe("Switch model");
    expect(trigger.sublist.placeholder).toBe("Search models...");

    const items = trigger.sublist.items;
    expect(
      items.map((contribution) => ({
        id: contribution.id,
        selected: selected(contribution),
      })),
    ).toEqual([
      { id: "models:codex:shared", selected: true },
      { id: "models:claude:shared", selected: false },
    ]);
    expect(items[1].presentation).toMatchObject({
      path: ["Claude", "Claude model"],
      testId: "command-center-model-host:claude:shared",
    });

    items[0].run?.();
    items[1].run?.();
    expect(selections).toEqual(["claude:shared"]);
  });

  it("publishes thinking choices only when selection is meaningful", () => {
    const selections: string[] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        thinking: {
          options: THINKING_OPTIONS,
          selectedId: "high",
          select: (id) => {
            selections.push(id);
          },
        },
      }),
    ).filter((contribution) => contribution.group === "thinking");

    expect(contributions.map((contribution) => contribution.id)).toEqual([
      "thinking:low",
      "thinking:high",
      "thinking:xhigh",
    ]);
    expect(contributions.map(selected)).toEqual([false, true, false]);
    for (const contribution of contributions) contribution.run?.();
    expect(selections).toEqual(["low", "xhigh"]);

    const singleOption = buildAgentControlContributions(
      makeSource({
        thinking: {
          options: [{ id: "high", label: "High" }],
          selectedId: "high",
        },
      }),
    );
    expect(singleOption.filter((contribution) => contribution.group === "thinking")).toEqual([]);
  });

  it("formats access modes, excludes planning modes, and marks the current mode", () => {
    const selections: string[] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        modes: {
          options: CLAUDE_MODES,
          selectedId: "default",
          defaultModeId: "default",
          select: (id) => {
            selections.push(id);
          },
        },
      }),
    ).filter((contribution) => contribution.group === "modes");

    expect(
      contributions.map((contribution) => ({
        id: contribution.id,
        path:
          contribution.presentation.kind === "choice" ? contribution.presentation.path : undefined,
        selected: selected(contribution),
      })),
    ).toEqual([
      { id: "modes:default", path: ["Mode", "Always ask"], selected: true },
      { id: "modes:acceptEdits", path: ["Mode", "Accept file edits"], selected: false },
    ]);
    contributions[1].run?.();
    expect(selections).toEqual(["acceptEdits"]);
  });

  it("toggles mode-based Plan through the plan mode and provider default", () => {
    const selections: string[] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        modes: {
          options: CLAUDE_MODES,
          selectedId: "plan",
          defaultModeId: "default",
          select: (id) => {
            selections.push(id);
          },
        },
      }),
    ).filter((contribution) => contribution.group === "plan-mode");

    expect(
      contributions.map((contribution) => ({
        id: contribution.id,
        selected: selected(contribution),
      })),
    ).toEqual([
      { id: "plan-mode:on", selected: true },
      { id: "plan-mode:off", selected: false },
    ]);
    contributions[1].run?.();
    expect(selections).toEqual(["default"]);
  });

  it("does not use a planning provider default as the Plan off target", () => {
    const selections: string[] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        modes: {
          options: [
            { id: "research", label: "Research", colorTier: "planning" },
            { id: "default", label: "Default", colorTier: "safe" },
          ],
          selectedId: "research",
          defaultModeId: "research",
          select: (id) => {
            selections.push(id);
          },
        },
      }),
    ).filter((contribution) => contribution.group === "plan-mode");

    contributions[1].run?.();
    expect(selections).toEqual(["default"]);
  });

  it("prefers the plan_mode feature and reads its canonical value", () => {
    const calls: [string, unknown][] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        modes: {
          options: CLAUDE_MODES,
          selectedId: "default",
          defaultModeId: "default",
        },
        optionControls: {
          controls: [toggleControl("plan_mode", "list-todo")],
          options: { plan_mode: true },
          onSetOption: (id, value) => {
            calls.push([id, value]);
          },
        },
      }),
    ).filter((contribution) => contribution.group === "plan-mode");

    expect(contributions.map(selected)).toEqual([true, false]);
    contributions[1].run?.();
    expect(calls).toEqual([["plan_mode", false]]);
  });

  it("publishes Fast only for an available toggle and ignores unrelated features", () => {
    const calls: [string, unknown][] = [];
    const contributions = buildAgentControlContributions(
      makeSource({
        optionControls: {
          controls: [toggleControl("fast_mode", "zap"), toggleControl("auto_accept")],
          options: { fast_mode: false, auto_accept: true },
          onSetOption: (id, value) => {
            calls.push([id, value]);
          },
        },
      }),
    );
    const fast = contributions.filter((contribution) => contribution.group === "fast-mode");

    expect(fast.map(selected)).toEqual([false, true]);
    expect(contributions.some((contribution) => contribution.id.includes("auto_accept"))).toBe(
      false,
    );
    fast[0].run?.();
    expect(calls).toEqual([["fast_mode", true]]);

    const unavailable = buildAgentControlContributions(makeSource());
    expect(unavailable.filter((contribution) => contribution.group === "fast-mode")).toEqual([]);
  });

  it("centralizes group ordering between built-in result sections", () => {
    const contributions = buildAgentControlContributions(
      makeSource({
        models: {
          providers: [provider({ id: "claude", label: "Claude" })],
          selectedProvider: "claude",
          selectedModelId: "shared",
        },
        thinking: { options: THINKING_OPTIONS, selectedId: "high" },
        modes: {
          options: CLAUDE_MODES,
          selectedId: "default",
          defaultModeId: "default",
        },
        optionControls: { controls: [toggleControl("fast_mode")], options: {} },
      }),
    );
    const ranks = new Map<string, number>();
    for (const contribution of contributions) {
      ranks.set(contribution.group, contribution.groupRank);
      if (contribution.sublist) {
        expect(contribution.visibility).toBe("always");
      } else {
        expect(contribution.visibility).toBe("query");
      }
    }

    expect([...ranks.entries()]).toEqual([
      ["agent", -0.5],
      ["thinking", 1.1],
      ["modes", 1.2],
      ["plan-mode", 1.3],
      ["fast-mode", 1.4],
    ]);
    for (const rank of ranks.values()) expect(rank).toBeLessThan(2);
    expect(new Set(contributions.map((contribution) => contribution.id)).size).toBe(
      contributions.length,
    );
  });
});
