import { isWrapperLaunch } from "@getpaseo/plugin/server/usage";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

/**
 * Explicit allowlist of non-secret config-directory and credential-store locator
 * environment variables read by usage sources during host discovery.
 *
 * Raw auth tokens, API keys, and arbitrary custom provider env vars are never
 * included here and never cross into usage source discovery.
 */
const USAGE_DISCOVERY_LOCATOR_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "USER",
  "APPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DB",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
  "PI_PROFILE",
  "OMP_PROFILE",
  "KIMI_CODE_HOME",
  "AGENT_CLI_CREDENTIAL_STORE",
] as const;

const USAGE_DISCOVERY_LOCATOR_ENV_SET: ReadonlySet<string> = new Set(
  USAGE_DISCOVERY_LOCATOR_ENV_KEYS,
);

function filterUsageDiscoveryEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const key of USAGE_DISCOVERY_LOCATOR_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) filtered[key] = value;
  }
  return filtered;
}

function hasNonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function isEnabledFlag(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

export const CLAUDE_ISOLATING_FLAGS = ["--settings", "--setting-sources", "--bare"] as const;

export const CODEX_ISOLATING_FLAGS = [
  "-c",
  "--config",
  "-p",
  "--profile",
  "--oss",
  "--local-provider",
  "--remote",
  "--remote-auth-token-env",
  "--startup-sign-out",
] as const;

/**
 * Whether a provider's effective launch environment or command routes requests away from its
 * base provider's first-party local disk/Keychain login store (for example Bedrock, Vertex,
 * Foundry, a custom proxy base URL, an explicit login token env override, or a wrapper command).
 * Evaluated daemon-side so neither endpoint URLs nor auth secrets cross into usage plugins.
 */
function targetsForeignUsageEndpoint(
  baseProvider: string,
  effectiveEnv: Readonly<Record<string, string | undefined>>,
  launch?: Pick<ProviderLaunch, "command" | "args">,
): boolean {
  if (baseProvider === "claude") {
    if (
      isWrapperLaunch({
        launch,
        expectedBinary: "claude",
        isolatingFlags: CLAUDE_ISOLATING_FLAGS,
      })
    )
      return true;
    if (
      hasNonEmpty(effectiveEnv.CLAUDE_CODE_OAUTH_TOKEN) ||
      hasNonEmpty(effectiveEnv.ANTHROPIC_API_KEY) ||
      hasNonEmpty(effectiveEnv.ANTHROPIC_AUTH_TOKEN)
    ) {
      return true;
    }
    const baseUrl = effectiveEnv.ANTHROPIC_BASE_URL?.trim();
    const foreignUrl =
      Boolean(baseUrl) &&
      baseUrl!.replace(/\/+$/, "").toLowerCase() !== "https://api.anthropic.com";
    return (
      isEnabledFlag(effectiveEnv.CLAUDE_CODE_USE_BEDROCK) ||
      isEnabledFlag(effectiveEnv.CLAUDE_CODE_USE_VERTEX) ||
      isEnabledFlag(effectiveEnv.CLAUDE_CODE_USE_FOUNDRY) ||
      foreignUrl
    );
  }
  if (baseProvider === "codex") {
    if (
      isWrapperLaunch({
        launch,
        expectedBinary: "codex",
        isolatingFlags: CODEX_ISOLATING_FLAGS,
      })
    )
      return true;
    return (
      hasNonEmpty(effectiveEnv.CODEX_API_KEY) ||
      hasNonEmpty(effectiveEnv.CODEX_ACCESS_TOKEN) ||
      hasNonEmpty(effectiveEnv.OPENAI_BASE_URL)
    );
  }
  if (baseProvider === "cursor") {
    return Boolean(effectiveEnv.CURSOR_API_KEY || effectiveEnv.CURSOR_AUTH_TOKEN);
  }
  return false;
}

export interface SelectProviderUsageEnvInput {
  provider: string;
  env: Readonly<Record<string, string | undefined>>;
  configuredEnvKeys?: readonly string[];
  launch?: Pick<ProviderLaunch, "command" | "args">;
}

/**
 * Resolve the sanitized locator environment for configured-provider host discovery,
 * or `null` when the provider configures no locator variable, uses a wrapper command,
 * overrides login via an env token, or targets a foreign endpoint.
 */
export function selectProviderUsageEnv({
  provider,
  env,
  configuredEnvKeys,
  launch,
}: SelectProviderUsageEnvInput): Record<string, string> | null {
  if (
    configuredEnvKeys !== undefined &&
    !configuredEnvKeys.some(
      (key) => env[key] !== undefined && USAGE_DISCOVERY_LOCATOR_ENV_SET.has(key),
    )
  ) {
    return null;
  }
  if (targetsForeignUsageEndpoint(provider, env, launch)) return null;
  const sanitized = filterUsageDiscoveryEnv(env);
  return Object.keys(sanitized).length > 0 ? sanitized : null;
}
