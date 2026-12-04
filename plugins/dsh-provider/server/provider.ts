import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { createDshInstallation } from "./installation.js";
import { dshModels } from "./models.js";
import { dshToolCalls } from "./tool-calls.js";

export function createDshProvider(): ProviderRegistration {
  return {
    requiresConfiguration: true,
    ...runAcpProvider({
      id: "dsh",
      label: "DeepSeek Harness",
      description: "DeepSeek's open-source agent harness through `dsh --profile acp`",
      icon: "icon.svg",
      command: ["dsh", "--profile", "acp"],
      acpOptions: { startupTimeoutMs: 30_000, perModelThinkingOptions: true },
      transformers: [dshModels, dshToolCalls],
    }),
    docsUrl: "https://paseo.sh/docs/supported-providers/dsh",
    installation: createDshInstallation(),
  };
}
