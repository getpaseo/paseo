import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";

export function createRoderProvider(): ProviderRegistration {
  return {
    requiresConfiguration: true,
    ...runAcpProvider({
      id: "roder",
      label: "Roder",
      description: "Roder's local coding agent through its ACP stdio endpoint",
      icon: "icon.svg",
      command: ["roder", "acp"],
      acpOptions: { protocol: "v1", workspaceOnlyCatalog: true },
    }),
    docsUrl: "https://paseo.sh/docs/supported-providers/roder",
  };
}
