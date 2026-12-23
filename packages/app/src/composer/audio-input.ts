import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";

/**
 * Whether the composer offers audio: the host must take audio attachments and the selected
 * model must list "audio" among its input modalities. A model the catalog does not know, or one
 * that does not say, gets no audio; the host refuses it anyway.
 */
export function modelAcceptsAudio(input: {
  hostSupportsAudio: boolean;
  models: readonly AgentModelDefinition[] | null | undefined;
  /** The selected model, or null when the agent runs its provider's default. */
  modelId: string | null | undefined;
}): boolean {
  if (!input.hostSupportsAudio || !input.models?.length) return false;
  const model = input.modelId
    ? (input.models.find((candidate) => candidate.id === input.modelId) ??
      input.models.find((candidate) => candidate.aliases?.includes(input.modelId ?? "")))
    : (input.models.find((candidate) => candidate.isDefault) ?? input.models[0]);
  return model?.inputModalities?.includes("audio") === true;
}

interface ProviderModels {
  provider: string;
  models?: readonly AgentModelDefinition[];
}

/**
 * Whether the composer offers audio for what will run the next turn. A draft uses the model picked
 * in its controls. A running agent uses a staged provider switch when there is one, since the
 * message is sent to the new provider, and otherwise its own provider and model.
 */
export function composerAcceptsAudio(input: {
  hostSupportsAudio: boolean;
  draft?: { models: readonly AgentModelDefinition[]; selectedModel: string } | null;
  stagedSwitch?: { provider: string; model: string | null } | null;
  agent: { provider: string | null; model: string | null };
  providerEntries: readonly ProviderModels[] | null | undefined;
}): boolean {
  if (input.draft) {
    return modelAcceptsAudio({
      hostSupportsAudio: input.hostSupportsAudio,
      models: input.draft.models,
      modelId: input.draft.selectedModel || null,
    });
  }
  const target = input.stagedSwitch ?? input.agent;
  return modelAcceptsAudio({
    hostSupportsAudio: input.hostSupportsAudio,
    models: input.providerEntries?.find((entry) => entry.provider === target.provider)?.models,
    modelId: target.model,
  });
}
