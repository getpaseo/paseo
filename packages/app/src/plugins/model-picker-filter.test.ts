import { describe, expect, it } from "vitest";
import type { AgentProfilePicker } from "@/agent-profiles";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { filterComposerModelPicker } from "./model-picker-filter";

const providers: ProviderSelectorProvider[] = ["coding", "planning", "review"].map((id) => ({
  id,
  label: id,
  modelSelection: {
    kind: "models",
    rows: [
      {
        provider: id,
        providerLabel: id,
        favoriteKey: id + ":fast",
        modelId: "fast",
        modelLabel: "Fast",
      },
    ],
  },
}));
const profiles: AgentProfilePicker = {
  target: "draft",
  applyProfile() {},
  rows: ["one", "two"].map((id) => ({
    id,
    provider: "planning",
    modelId: "fast",
    name: id,
    summary: "",
    color: "",
    icon: "",
  })),
};
const hidden = {
  hiddenProviderIds: ["planning"],
  hiddenProfileIds: ["one"],
  selectedProviderLabel: "Current team member",
};
const plugins = [
  {
    serverId: "host",
    modelPickerFilters: [hidden, { hiddenProviderIds: ["review"], hiddenProfileIds: [] }],
  },
  {
    serverId: "other",
    modelPickerFilters: [{ hiddenProviderIds: ["coding"], hiddenProfileIds: ["two"] }],
  },
];

describe("composer model picker filters", () => {
  it("keeps the original inputs for a host without registrations", () => {
    const result = filterComposerModelPicker(plugins, null, providers, profiles, "coding");
    expect(result.providers).toBe(providers);
    expect(result.profiles).toBe(profiles);
  });

  it("combines host-local registrations before projecting browse and search rows", () => {
    const result = filterComposerModelPicker(plugins, "host", providers, profiles, "coding");
    expect(result.providers).toEqual([providers[0]]);
    expect(result.profiles?.rows).toEqual([profiles.rows[1]]);
    expect(result.profiles?.applyProfile).toBe(profiles.applyProfile);
  });

  it("preserves the identity of the selected provider and its model rows", () => {
    const result = filterComposerModelPicker(plugins, "host", providers, profiles, "planning");
    expect(result.providers.map((p) => p.id)).toEqual(["coding", "planning"]);
    const selected = result.providers[1];
    expect(selected.label).toBe("Current team member");
    expect(selected.modelSelection).toMatchObject({
      rows: [
        {
          provider: "planning",
          providerLabel: "Current team member",
          modelId: "fast",
          favoriteKey: "planning:fast",
        },
      ],
    });
    expect(providers[1].label).toBe("planning");
  });
});
