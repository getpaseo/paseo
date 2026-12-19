import { describe, expect, it } from "vitest";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { composerAcceptsAudio, modelAcceptsAudio } from "./audio-input";

const hearing: AgentModelDefinition = {
  provider: "codex",
  id: "model-that-hears",
  label: "Model that hears",
  inputModalities: ["text", "image", "audio"],
};
const deaf: AgentModelDefinition = {
  provider: "codex",
  id: "model-without-audio",
  label: "Model without audio",
  isDefault: true,
  inputModalities: ["text", "image"],
};
const silent: AgentModelDefinition = {
  provider: "codex",
  id: "model-that-does-not-say",
  label: "Model that does not say",
};
const models = [hearing, deaf, silent];

describe("modelAcceptsAudio", () => {
  it("offers audio only for a model that lists it", () => {
    expect(modelAcceptsAudio({ hostSupportsAudio: true, models, modelId: hearing.id })).toBe(true);
    expect(modelAcceptsAudio({ hostSupportsAudio: true, models, modelId: deaf.id })).toBe(false);
    expect(modelAcceptsAudio({ hostSupportsAudio: true, models, modelId: silent.id })).toBe(false);
    expect(modelAcceptsAudio({ hostSupportsAudio: true, models, modelId: "unknown" })).toBe(false);
  });

  it("offers no audio when the host cannot take it", () => {
    expect(modelAcceptsAudio({ hostSupportsAudio: false, models, modelId: hearing.id })).toBe(
      false,
    );
  });

  it("judges an agent on its provider default by the default model", () => {
    expect(modelAcceptsAudio({ hostSupportsAudio: true, models, modelId: null })).toBe(false);
    expect(
      modelAcceptsAudio({
        hostSupportsAudio: true,
        models: [{ ...hearing, isDefault: true }, deaf],
        modelId: null,
      }),
    ).toBe(true);
  });

  it("finds a model by its alias", () => {
    expect(
      modelAcceptsAudio({
        hostSupportsAudio: true,
        models: [{ ...hearing, aliases: ["hears"] }],
        modelId: "hears",
      }),
    ).toBe(true);
  });
});

describe("composerAcceptsAudio", () => {
  const providerEntries = [
    { provider: "codex", models },
    {
      provider: "claude",
      models: [{ provider: "claude", id: "claude-model", label: "Claude model" }],
    },
  ];

  it("uses the model picked in a draft", () => {
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        draft: { models, selectedModel: hearing.id },
        agent: { provider: null, model: null },
        providerEntries: undefined,
      }),
    ).toBe(true);
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        draft: { models, selectedModel: deaf.id },
        agent: { provider: null, model: null },
        providerEntries: undefined,
      }),
    ).toBe(false);
  });

  it("uses a running agent's provider and model", () => {
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        agent: { provider: "codex", model: hearing.id },
        providerEntries,
      }),
    ).toBe(true);
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        agent: { provider: "claude", model: "claude-model" },
        providerEntries,
      }),
    ).toBe(false);
  });

  it("follows a staged provider switch, which receives the next message", () => {
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        stagedSwitch: { provider: "claude", model: "claude-model" },
        agent: { provider: "codex", model: hearing.id },
        providerEntries,
      }),
    ).toBe(false);
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        stagedSwitch: { provider: "codex", model: hearing.id },
        agent: { provider: "claude", model: "claude-model" },
        providerEntries,
      }),
    ).toBe(true);
  });

  it("offers no audio before the provider's models load", () => {
    expect(
      composerAcceptsAudio({
        hostSupportsAudio: true,
        agent: { provider: "codex", model: hearing.id },
        providerEntries: undefined,
      }),
    ).toBe(false);
  });
});
