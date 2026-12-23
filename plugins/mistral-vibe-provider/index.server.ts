import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { createMistralVibeProvider } from "./server/provider.js";
import { discover, fetchUsage } from "./server/usage.js";

const VIBE_LOCATOR_ENV_KEYS = [
  "VIBE_HOME",
  "VIBE_TOKEN_STORE",
  "VIBE_AUTH_MECHANISM",
  "VIBE_CLI_OIDC_ENABLED",
  "VIBE_CLI_OIDC_ISSUER",
  "VIBE_CLI_OIDC_CLIENT_ID",
  "VIBE_CLI_OIDC_AUDIENCE",
  "VIBE_CLI_OIDC_ORGANIZATION_ID",
  "VIBE_CLI_OIDC_WORKSPACE_ID",
] as const;

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "mistral-vibe",
    label: "Mistral Vibe",
    icon: "icon.svg",
    provider: "mistral-vibe",
    providers: ["mistral-vibe"],
    locatorEnvKeys: VIBE_LOCATOR_ENV_KEYS,
    input: inputSchema,
    discover: (scope) => discover(scope),
    fetch: fetchUsage,
  });
  server.registerProvider(createMistralVibeProvider());
  return () => {};
}
