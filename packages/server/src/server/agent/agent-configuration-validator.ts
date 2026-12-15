import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { HubExecutionAgentValidationIssue } from "@getpaseo/protocol/messages";

import type { ProviderSnapshotEntry } from "./agent-sdk-types.js";
import { filterPickerAgentModels, filterSelectableAgentModels } from "./agent-sdk-types.js";

export interface AgentConfigurationValidationInput {
  provider: string;
  cwd?: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  providerOptions?: ProviderOptions;
}

interface AgentConfigurationValidationContext {
  input: AgentConfigurationValidationInput;
  provider: ProviderSnapshotEntry;
}

export function validateAgentConfigurationAgainstProvider({
  input,
  provider,
}: AgentConfigurationValidationContext): HubExecutionAgentValidationIssue[] {
  const issues: HubExecutionAgentValidationIssue[] = [];
  const requestedModel = input.model;
  const models = requestedModel
    ? filterSelectableAgentModels(provider.models)
    : filterPickerAgentModels(provider.models);
  const selectedModel = requestedModel
    ? models.find((model) => model.id === requestedModel || model.aliases?.includes(requestedModel))
    : (models.find((model) => model.isDefault) ?? models[0]);

  if (requestedModel && !selectedModel) {
    issues.push({
      path: ["model"],
      message: `Model '${requestedModel}' is not available for provider '${input.provider}'`,
    });
  }
  if (input.modeId && !provider.modes?.some((mode) => mode.id === input.modeId)) {
    issues.push({
      path: ["modeId"],
      message: `Mode '${input.modeId}' is not available for provider '${input.provider}'`,
    });
  }
  if (
    input.thinkingOptionId &&
    !selectedModel?.thinkingOptions?.some((option) => option.id === input.thinkingOptionId)
  ) {
    issues.push({
      path: ["thinkingOptionId"],
      message: `Thinking option '${input.thinkingOptionId}' is not available for provider '${input.provider}'`,
    });
  }

  return issues;
}
