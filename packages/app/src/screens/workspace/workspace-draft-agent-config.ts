import type { AgentSessionConfig } from "@getpaseo/protocol/agent-types";

export function buildWorkspaceDraftAgentConfig(input: {
  provider: AgentSessionConfig["provider"];
  cwd: string;
  modeId?: string;
  model?: string;
  selectionSource?: AgentSessionConfig["selectionSource"];
  thinkingOptionId?: string;
  providerOptions?: Record<string, unknown>;
  systemPrompt?: string;
}): AgentSessionConfig {
  return {
    provider: input.provider,
    cwd: input.cwd,
    ...(input.modeId ? { modeId: input.modeId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.selectionSource ? { selectionSource: input.selectionSource } : {}),
    ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
  };
}
