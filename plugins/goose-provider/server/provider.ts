import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { gooseConfigFingerprint } from "./catalog-cache-key.js";
import { gooseModels } from "./models.js";
import { gooseSystemPrompt } from "./system-prompt.js";

export function createGooseProvider(): ProviderRegistration {
  const provider = runAcpProvider({
    id: "goose",
    label: "goose",
    description: "A local, extensible, open source AI agent that automates engineering tasks",
    icon: "icon.svg",
    command: ["goose", "acp"],
    transformers: [gooseModels, gooseSystemPrompt],
  });
  return {
    ...provider,
    requiresConfiguration: true,
    async getCatalogCacheKey(options) {
      const key = await provider.getCatalogCacheKey?.(options);
      if (key === undefined || !options.launch) return key;
      const configFingerprint = await gooseConfigFingerprint(options.launch.env);
      return `goose-config:${configFingerprint}:${key}`;
    },
  };
}
