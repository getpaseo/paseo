import type { Usage } from "@agentclientprotocol/sdk";
import type { ProviderUsage } from "../provider.js";

export function mapAcpTokenUsage(usage: Usage): ProviderUsage {
  return {
    inputTokens: usage.inputTokens ?? undefined,
    outputTokens: usage.outputTokens ?? undefined,
    cachedInputTokens: usage.cachedReadTokens ?? undefined,
    cacheWriteTokens: usage.cachedWriteTokens ?? undefined,
    reasoningTokens: usage.thoughtTokens ?? undefined,
  };
}
