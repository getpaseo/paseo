import { describe, expect, it } from "vitest";
import type { AgentMode } from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import { isUnattendedMode, resolveAgentControlsMode, resolveNextAgentModeId } from "./mode";

const PLAN_MODE = { id: "plan", label: "Plan" } satisfies AgentMode;

const MODES = [
  PLAN_MODE,
  { id: "build", label: "Build" },
  { id: "full-access", label: "Full Access" },
] satisfies AgentMode[];

describe("resolveAgentControlsMode", () => {
  it("uses ready mode when no controlled agent controls are provided", () => {
    expect(resolveAgentControlsMode(undefined)).toBe("ready");
  });

  it("uses draft mode when controlled agent controls are provided", () => {
    expect(
      resolveAgentControlsMode({
        providerDefinitions: [],
        selectedProvider: "codex",
        modeOptions: [],
        selectedMode: "",
        onSelectMode: () => undefined,
        models: [],
        selectedModel: "",
        effectiveModelId: "",
        onSelectModel: () => true,
        isModelLoading: false,
        modelSelectorProviders: [],
        isAllModelsLoading: false,
        onSelectProviderAndModel: () => true,
        options: {},
        onSetOption: () => undefined,
        thinkingOptions: [],
        selectedThinkingOptionId: "",
        onSelectThinkingOption: () => undefined,
        onApplyAgentProfile: () => undefined,
        metadata: {},
        onSetMetadata: () => undefined,
      }),
    ).toBe("draft");
  });
});

describe("resolveNextAgentModeId", () => {
  it("cycles from the selected mode to the next mode", () => {
    expect(resolveNextAgentModeId({ modeOptions: MODES, selectedMode: "build" })).toBe(
      "full-access",
    );
  });

  it("wraps from the last mode to the first mode", () => {
    expect(resolveNextAgentModeId({ modeOptions: MODES, selectedMode: "full-access" })).toBe(
      "plan",
    );
  });

  it("treats an empty selection as the visible first mode", () => {
    expect(resolveNextAgentModeId({ modeOptions: MODES, selectedMode: "" })).toBe("build");
  });

  it("treats a stale selection as the visible first mode", () => {
    expect(resolveNextAgentModeId({ modeOptions: MODES, selectedMode: "deleted-mode" })).toBe(
      "build",
    );
  });

  it("returns null when there are fewer than two modes", () => {
    expect(resolveNextAgentModeId({ modeOptions: [], selectedMode: "" })).toBeNull();
    expect(resolveNextAgentModeId({ modeOptions: [PLAN_MODE], selectedMode: "plan" })).toBeNull();
  });
});

describe("isUnattendedMode", () => {
  const providerDefinitions: AgentProviderDefinition[] = [
    {
      id: "antigravity",
      label: "Antigravity",
      description: "Antigravity",
      defaultModeId: "auto",
      modes: [
        {
          id: "auto",
          label: "Auto",
          icon: "Shield",
          colorTier: "dangerous",
          isUnattended: false,
        },
        {
          id: "full-access",
          label: "Full access",
          icon: "ShieldOff",
          colorTier: "moderate",
          isUnattended: true,
        },
      ],
    },
    {
      id: "legacy-daemon",
      label: "Legacy",
      description: "Legacy daemon without isUnattended",
      defaultModeId: "default",
      modes: [
        { id: "default", label: "Default", icon: "Shield", colorTier: "safe" },
        { id: "bypass", label: "Bypass", icon: "ShieldOff", colorTier: "dangerous" },
      ],
    },
  ];

  it("uses explicit mode.isUnattended independently of colorTier", () => {
    expect(
      isUnattendedMode(
        { id: "full-access", label: "Full access", colorTier: "moderate", isUnattended: true },
        "custom",
        [],
      ),
    ).toBe(true);
    expect(
      isUnattendedMode(
        { id: "auto", label: "Auto", colorTier: "dangerous", isUnattended: false },
        "custom",
        [],
      ),
    ).toBe(false);
  });

  it("reads isUnattended from provider definitions when omitted on the mode entry", () => {
    expect(
      isUnattendedMode(
        { id: "full-access", label: "Full access" },
        "antigravity",
        providerDefinitions,
      ),
    ).toBe(true);
    expect(
      isUnattendedMode({ id: "auto", label: "Auto" }, "antigravity", providerDefinitions),
    ).toBe(false);
  });

  it("falls back to colorTier === 'dangerous' for older daemons that omit isUnattended", () => {
    expect(
      isUnattendedMode({ id: "bypass", label: "Bypass" }, "legacy-daemon", providerDefinitions),
    ).toBe(true);
    expect(
      isUnattendedMode({ id: "default", label: "Default" }, "legacy-daemon", providerDefinitions),
    ).toBe(false);
    expect(
      isUnattendedMode({ id: "yolo", label: "Yolo", colorTier: "dangerous" }, "unknown", []),
    ).toBe(true);
  });
});
