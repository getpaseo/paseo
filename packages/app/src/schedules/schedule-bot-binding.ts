import type { AgentProfile } from "@getpaseo/client";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";

export interface ScheduleBotBinding {
  agentProfileId: string;
  botName: string;
  provider: AgentProvider;
  model: string;
  modeId: string;
  thinkingOptionId: string;
  systemPrompt: string;
  providerOptions: Record<string, unknown>;
}

export function seedScheduleBotBinding(bot: AgentProfile): ScheduleBotBinding {
  return {
    agentProfileId: bot.id,
    botName: bot.name,
    provider: bot.provider,
    model: bot.model?.trim() ?? "",
    modeId: bot.modeId?.trim() ?? "",
    thinkingOptionId: bot.thinkingOptionId?.trim() ?? "",
    systemPrompt: bot.systemPrompt?.trim() ?? "",
    providerOptions: { ...bot.options },
  };
}

export function scheduleBotBindingFromConfig(config: {
  agentProfileId?: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  systemPrompt?: string;
  providerOptions?: Record<string, unknown>;
  title?: string | null;
}): ScheduleBotBinding | null {
  if (!config.agentProfileId) return null;
  return {
    agentProfileId: config.agentProfileId,
    botName: config.title?.trim() || config.agentProfileId,
    provider: config.provider,
    model: config.model?.trim() ?? "",
    modeId: config.modeId?.trim() ?? "",
    thinkingOptionId: config.thinkingOptionId?.trim() ?? "",
    systemPrompt: config.systemPrompt?.trim() ?? "",
    providerOptions: { ...config.providerOptions },
  };
}
