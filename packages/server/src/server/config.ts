import { configurationEnvironment } from "./config-environment.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaseoNodeEnv } from "./paseo-env.js";
import { z } from "zod";
import { expandTilde } from "../utils/path.js";

import type { PaseoDaemonConfig } from "./bootstrap.js";
import {
  loadPersistedConfig,
  LogFormatSchema,
  LogLevelSchema,
  type PersistedConfig,
} from "./persisted-config.js";
import type { AgentProvider } from "./agent/agent-sdk-types.js";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
} from "./agent/provider-launch-config.js";
import { ProviderOverrideSchema } from "./agent/provider-launch-config.js";
import { AgentProviderSchema } from "@getpaseo/protocol/provider-manifest";
import { hashDaemonPassword } from "./auth.js";
import { resolveSpeechConfig } from "./speech/speech-config-resolver.js";
import { readSpeechSettings } from "./speech/speech-settings.js";
import { mergeHostnames, parseHostnamesEnv, type HostnamesConfig } from "./hostnames.js";
import { resolveGitProcessPolicy } from "../utils/git-process-scheduler.js";
import { normalizeDaemonToolGroups, type ResolvedDaemonToolsConfig } from "./tools-config.js";
import { BUILTIN_BOT_BUILDER_ID, type AgentProfile } from "@getpaseo/protocol/messages";
import { createBuiltinBotBuilderBot, createBuiltinVideoStudioBot } from "./agent/builtin-bots.js";

export {
  loadPersistedConfig,
  readPersistedConfig,
  savePersistedConfig,
  getPersistedConfigValue,
  editPersistedConfig,
  type PersistedConfig,
} from "./persisted-config.js";
export { getMainListenAddress } from "./listeners.js";

const DEFAULT_PORT = 6767;
const DEFAULT_RELAY_ENDPOINT = "relay.paseo.sh:443";
const DEFAULT_APP_BASE_URL = "https://app.paseo.sh";
const DEFAULT_TRUSTED_PROXIES = ["loopback"];

interface ResolveBundledWebUiDistDirInput {
  moduleUrl?: string | URL;
  resourcesPath?: string;
}

export function resolveBundledWebUiDistDir(input: ResolveBundledWebUiDistDirInput = {}): string {
  const moduleUrl = input.moduleUrl ?? import.meta.url;
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));

  if (path.basename(moduleDir) === "server" && path.basename(path.dirname(moduleDir)) === "src") {
    return path.resolve(moduleDir, "..", "..", "dist", "server", "web-ui");
  }

  if (
    path.basename(moduleDir) === "server" &&
    path.basename(path.dirname(moduleDir)) === "server" &&
    path.basename(path.dirname(path.dirname(moduleDir))) === "dist"
  ) {
    const appDistDir = input.resourcesPath ? path.join(input.resourcesPath, "app-dist") : null;

    if (appDistDir && existsSync(appDistDir)) {
      return appDistDir;
    }

    return path.resolve(moduleDir, "..", "web-ui");
  }

  return path.resolve(moduleDir, "web-ui");
}

const processResourcesPath = "resourcesPath" in process ? process.resourcesPath : undefined;
const BUNDLED_WEB_UI_DIST_DIR = resolveBundledWebUiDistDir({
  resourcesPath: typeof processResourcesPath === "string" ? processResourcesPath : undefined,
});

function parseBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  return undefined;
}

function normalizeLogEnv(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  return value.trim().toLowerCase();
}

function resolveGitProcessConfig(
  env: NodeJS.ProcessEnv,
  persisted: ReturnType<typeof loadPersistedConfig>,
): NonNullable<PaseoDaemonConfig["git"]> {
  return resolveGitProcessPolicy({
    env,
    persisted: persisted.daemon?.git,
  });
}

export type CliConfigOverrides = Partial<{
  listen: string;
  relayEnabled: boolean;
  relayUseTls: boolean;
  toolsEnabled: boolean;
  // COMPAT(legacyMcpCliFlags): added in v0.18.2, remove after 2027-06-01.
  mcpEnabled: boolean;
  mcpInjectIntoAgents: boolean;
  webUiEnabled: boolean;
  hostnames: HostnamesConfig;
}>;

type TrustedProxiesConfig = true | string[];

function resolveLogConfigFromEnv(
  env: NodeJS.ProcessEnv,
  persisted: PersistedConfig,
): PersistedConfig["log"] {
  const level = parseLogLevelEnv(env.PASEO_LOG_LEVEL ?? env.PASEO_LOG);
  const format = parseLogFormatEnv(env.PASEO_LOG_FORMAT);
  const console = resolveConsoleLogConfigFromEnv(env, persisted.log?.console);
  const file = resolveFileLogConfigFromEnv(env, persisted.log?.file);

  if (level === undefined && format === undefined && !console && !file) {
    return persisted.log;
  }

  return {
    ...persisted.log,
    ...(level !== undefined ? { level } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(console ? { console } : {}),
    ...(file ? { file } : {}),
  };
}

function resolveConsoleLogConfigFromEnv(
  env: NodeJS.ProcessEnv,
  persisted: NonNullable<PersistedConfig["log"]>["console"],
): NonNullable<PersistedConfig["log"]>["console"] {
  const level = parseLogLevelEnv(env.PASEO_LOG_CONSOLE_LEVEL);
  const format = parseLogFormatEnv(env.PASEO_LOG_CONSOLE_FORMAT);
  if (level === undefined && format === undefined) return undefined;
  return {
    ...persisted,
    ...(level !== undefined ? { level } : {}),
    ...(format !== undefined ? { format } : {}),
  };
}

function resolveFileLogConfigFromEnv(
  env: NodeJS.ProcessEnv,
  persisted: NonNullable<PersistedConfig["log"]>["file"],
): NonNullable<PersistedConfig["log"]>["file"] {
  const level = parseLogLevelEnv(env.PASEO_LOG_FILE_LEVEL);
  const filePath = nonEmptyEnv(env.PASEO_LOG_FILE_PATH);
  const maxSize = nonEmptyEnv(env.PASEO_LOG_FILE_ROTATE_SIZE);
  const maxFiles = parsePositiveIntegerEnv(env.PASEO_LOG_FILE_ROTATE_COUNT);
  const hasRotateOverride = maxSize !== undefined || maxFiles !== undefined;
  if (level === undefined && filePath === undefined && !hasRotateOverride) return undefined;
  return {
    ...persisted,
    ...(level !== undefined ? { level } : {}),
    ...(filePath !== undefined ? { path: filePath } : {}),
    ...(hasRotateOverride
      ? {
          rotate: {
            ...persisted?.rotate,
            ...(maxSize !== undefined ? { maxSize } : {}),
            ...(maxFiles !== undefined ? { maxFiles } : {}),
          },
        }
      : {}),
  };
}

function parseLogLevelEnv(value: string | undefined): z.infer<typeof LogLevelSchema> | undefined {
  const parsed = LogLevelSchema.safeParse(normalizeLogEnv(value));
  return parsed.success ? parsed.data : undefined;
}

function parseLogFormatEnv(value: string | undefined): z.infer<typeof LogFormatSchema> | undefined {
  const parsed = LogFormatSchema.safeParse(normalizeLogEnv(value));
  return parsed.success ? parsed.data : undefined;
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parsePositiveIntegerEnv(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

const OptionalVoiceLlmProviderSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value): string | null =>
    typeof value === "string" ? value.trim().toLowerCase() : null,
  )
  .pipe(z.union([AgentProviderSchema, z.null()]));

function parseOptionalVoiceLlmProvider(value: unknown): AgentProvider | null {
  const parsed = OptionalVoiceLlmProviderSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function extractProviderOverrides(
  providers: Record<string, unknown> | undefined,
): Record<string, ProviderOverride> | undefined {
  if (!providers) {
    return undefined;
  }

  const providerOverrides = Object.entries(providers).flatMap(([providerId, provider]) => {
    const parsed = ProviderOverrideSchema.safeParse(provider);
    return parsed.success ? [[providerId, parsed.data] as const] : [];
  });

  return providerOverrides.length > 0 ? Object.fromEntries(providerOverrides) : undefined;
}

function extractAgentProviderSettings(
  providerOverrides: Record<string, ProviderOverride> | undefined,
): AgentProviderRuntimeSettingsMap | undefined {
  if (!providerOverrides) {
    return undefined;
  }

  const runtimeSettings = Object.entries(providerOverrides).flatMap(([providerId, provider]) => {
    const parsedProviderId = AgentProviderSchema.safeParse(providerId);
    if (!parsedProviderId.success || (!provider.command && !provider.env)) {
      return [];
    }

    return [
      [
        parsedProviderId.data,
        {
          command: provider.command
            ? {
                mode: "replace" as const,
                argv: provider.command,
              }
            : undefined,
          env: provider.env,
        },
      ] as const,
    ];
  });

  return runtimeSettings.length > 0
    ? (Object.fromEntries(runtimeSettings) as AgentProviderRuntimeSettingsMap)
    : undefined;
}

interface ResolveRelayInput {
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
  cliRelayEnabled: boolean | undefined;
  cliRelayUseTls: boolean | undefined;
  enabledFallback: boolean;
}

interface ResolvedRelay {
  enabled: boolean;
  enabledMutable: boolean;
  requireProtectedSecurity: boolean;
  endpoint: string;
  publicEndpoint: string;
  useTls: boolean;
  publicUseTls: boolean;
}

type EnvConfigErrorReason = "invalid_boolean" | "whitespace_only";

class EnvConfigError extends Error {
  constructor(
    readonly variable: string,
    readonly reason: EnvConfigErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "EnvConfigError";
  }
}

function resolveTlsFromEnv(input: {
  name: string;
  envValue: string | undefined;
  persistedValue: boolean | undefined;
  fallback: boolean;
}): boolean {
  const envTls = parseTlsEnv({ name: input.name, value: input.envValue });
  return envTls ?? input.persistedValue ?? input.fallback;
}

// Blank means unset. An unrecognized value throws: reading it as "false" would silently
// downgrade a TLS connection that the persisted config asked for.
function parseTlsEnv(input: { name: string; value: string | undefined }): boolean | undefined {
  const { name, value } = input;
  if (value === undefined || value.trim() === "") {
    return undefined;
  }
  const parsed = parseBooleanEnv(value);
  if (parsed === undefined) {
    throw new EnvConfigError(
      name,
      "invalid_boolean",
      `Invalid ${name} value ${JSON.stringify(value)}. Use true, false, 1, 0, yes, no, on, or off.`,
    );
  }
  return parsed;
}

function resolveRelayEndpoints(input: ResolveRelayInput): {
  endpoint: string;
  publicEndpoint: string;
} {
  const endpoint =
    input.env.PASEO_RELAY_ENDPOINT ??
    input.persisted.daemon?.relay?.endpoint ??
    DEFAULT_RELAY_ENDPOINT;
  const publicEndpoint =
    input.env.PASEO_RELAY_PUBLIC_ENDPOINT ??
    input.persisted.daemon?.relay?.publicEndpoint ??
    endpoint;
  return { endpoint, publicEndpoint };
}

function resolveRelayConfig(input: ResolveRelayInput): ResolvedRelay {
  const environmentEnabled = parseBooleanEnv(input.env.PASEO_RELAY_ENABLED);
  // COMPAT(relayOptInDefault): daemons whose startup config omitted this field
  // retain relay-on removal semantics until 2027-01-31. Modern homes use false.
  const enabled =
    input.cliRelayEnabled ??
    environmentEnabled ??
    input.persisted.daemon?.relay?.enabled ??
    input.enabledFallback;
  const { endpoint, publicEndpoint } = resolveRelayEndpoints(input);
  const useTls =
    input.cliRelayUseTls ??
    resolveTlsFromEnv({
      name: "PASEO_RELAY_USE_TLS",
      envValue: input.env.PASEO_RELAY_USE_TLS,
      persistedValue: input.persisted.daemon?.relay?.useTls,
      fallback: endpoint === DEFAULT_RELAY_ENDPOINT,
    });
  const publicUseTls = resolveTlsFromEnv({
    name: "PASEO_RELAY_PUBLIC_USE_TLS",
    envValue: input.env.PASEO_RELAY_PUBLIC_USE_TLS,
    persistedValue: input.persisted.daemon?.relay?.publicUseTls,
    fallback: useTls,
  });
  return {
    enabled,
    enabledMutable: input.cliRelayEnabled === undefined && environmentEnabled === undefined,
    requireProtectedSecurity: input.persisted.daemon?.relay?.requireProtectedSecurity ?? true,
    endpoint,
    publicEndpoint,
    useTls,
    publicUseTls,
  };
}

interface ResolvedVoiceLlm {
  provider: AgentProvider | null;
  providerExplicit: boolean;
  model: string | null;
}

// COMPAT(serviceProxyRemoved): added in v0.19.0, remove after 2027-06-01.
// Warn and ignore legacy serviceProxy config/env instead of failing daemon startup.
function collectDeprecatedConfigWarnings(
  env: NodeJS.ProcessEnv,
  persisted: ReturnType<typeof loadPersistedConfig>,
): string[] {
  const warnings: string[] = [];
  const hasPersistedServiceProxy = persisted.daemon?.serviceProxy !== undefined;
  const legacyEnvVars = [
    "PASEO_SERVICE_PROXY_ENABLED",
    "PASEO_SERVICE_PROXY_LISTEN",
    "PASEO_SERVICE_PROXY_PUBLIC_BASE_URL",
  ].filter((key) => env[key] !== undefined);

  if (hasPersistedServiceProxy) {
    warnings.push(
      "`daemon.serviceProxy` was removed in favor of tunnel providers and is now ignored.",
    );
  }
  if (legacyEnvVars.length > 0) {
    warnings.push(
      `${legacyEnvVars.join(", ")} ${legacyEnvVars.length === 1 ? "was" : "were"} removed in favor of tunnel providers and ${legacyEnvVars.length === 1 ? "is" : "are"} now ignored.`,
    );
  }
  return warnings;
}

interface ResolvedWebUi {
  enabled: boolean;
  distDir: string | null;
}

function resolveWebUiConfig(
  paseoHome: string,
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
  persisted: ReturnType<typeof loadPersistedConfig>,
): ResolvedWebUi {
  const enabled =
    cli?.webUiEnabled ??
    parseBooleanEnv(env.PASEO_WEB_UI_ENABLED) ??
    persisted.features?.webUi?.enabled ??
    false;
  const rawDistDir = env.PASEO_WEB_UI_DIST_DIR ?? persisted.features?.webUi?.distDir;
  const trimmedDistDir = rawDistDir?.trim();
  const distDir = trimmedDistDir
    ? path.resolve(path.isAbsolute(trimmedDistDir) ? trimmedDistDir : paseoHome, trimmedDistDir)
    : BUNDLED_WEB_UI_DIST_DIR;
  return {
    enabled,
    distDir,
  };
}

function resolveVoiceLlmConfig(
  env: NodeJS.ProcessEnv,
  persisted: ReturnType<typeof loadPersistedConfig>,
): ResolvedVoiceLlm {
  const envVoiceLlmProvider = parseOptionalVoiceLlmProvider(env.PASEO_VOICE_LLM_PROVIDER);
  const persistedVoiceLlmProvider = parseOptionalVoiceLlmProvider(
    persisted.features?.voiceMode?.llm?.provider,
  );
  return {
    provider: envVoiceLlmProvider ?? persistedVoiceLlmProvider ?? null,
    providerExplicit: envVoiceLlmProvider !== null || persistedVoiceLlmProvider !== null,
    model: persisted.features?.voiceMode?.llm?.model ?? null,
  };
}

function resolveCorsAllowedOrigins(
  env: NodeJS.ProcessEnv,
  persisted: ReturnType<typeof loadPersistedConfig>,
): string[] {
  const envCorsOrigins = env.PASEO_CORS_ORIGINS
    ? env.PASEO_CORS_ORIGINS.split(",").map((s) => s.trim())
    : [];
  const persistedCorsOrigins = persisted.daemon?.cors?.allowedOrigins ?? [];
  return Array.from(
    new Set([...persistedCorsOrigins, ...envCorsOrigins].filter((s) => s.length > 0)),
  );
}

function parseTrustedProxiesEnv(value: string | undefined): TrustedProxiesConfig | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  const normalized = trimmed.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return [];
  }

  return trimmed
    .split(",")
    .map((proxy) => proxy.trim())
    .filter((proxy) => proxy.length > 0);
}

function resolveTrustedProxiesConfig(
  env: NodeJS.ProcessEnv,
  persisted: ReturnType<typeof loadPersistedConfig>,
): TrustedProxiesConfig {
  return (
    parseTrustedProxiesEnv(env.PASEO_TRUSTED_PROXIES) ??
    persisted.daemon?.trustedProxies ??
    DEFAULT_TRUSTED_PROXIES
  );
}

// PASEO_LISTEN can be:
// - host:port (TCP), with optional comma-separated extra TCP listeners
// - /path/to/socket (Unix socket)
// - unix:///path/to/socket (Unix socket)
// Default is TCP at 127.0.0.1:6767
export function resolveListenAddress(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
  persisted: ReturnType<typeof loadPersistedConfig>,
): string {
  return (
    cli?.listen ??
    env.PASEO_LISTEN ??
    persisted.daemon?.listen ??
    `127.0.0.1:${env.PORT ?? DEFAULT_PORT}`
  );
}

// An empty value means no password is configured. A whitespace-only value is rejected so a
// typo cannot leave the daemon running without authentication.
function parsePasswordEnv(value: string | undefined): string | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const password = value.trim();
  if (password === "") {
    throw new EnvConfigError(
      "PASEO_PASSWORD",
      "whitespace_only",
      "PASEO_PASSWORD contains only whitespace. Set a password, or unset PASEO_PASSWORD to run without one.",
    );
  }
  return password;
}

function resolveAuthConfig(
  env: NodeJS.ProcessEnv,
  persisted: ReturnType<typeof loadPersistedConfig>,
): PaseoDaemonConfig["auth"] {
  const envPassword = parsePasswordEnv(env.PASEO_PASSWORD);
  if (envPassword) {
    return { password: hashDaemonPassword(envPassword), managedByEnv: true };
  }
  return persisted.daemon?.auth?.password
    ? { password: persisted.daemon.auth.password, managedByEnv: false }
    : undefined;
}

function resolveWorktreesRoot(
  paseoHome: string,
  persisted: ReturnType<typeof loadPersistedConfig>,
): string | undefined {
  const configuredRoot = persisted.worktrees?.root?.trim();
  if (!configuredRoot) {
    return undefined;
  }

  const expandedRoot = expandTilde(configuredRoot);
  return path.isAbsolute(expandedRoot)
    ? path.resolve(expandedRoot)
    : path.resolve(paseoHome, expandedRoot);
}

function resolveAppendSystemPrompt(persisted: ReturnType<typeof loadPersistedConfig>): string {
  return persisted.daemon?.appendSystemPrompt ?? "";
}

function resolveUsageEnabled(persisted: ReturnType<typeof loadPersistedConfig>): boolean {
  return persisted.daemon?.usage?.enabled !== false;
}

function resolveToolsEnabledFromCli(cli: CliConfigOverrides | undefined): boolean | undefined {
  if (cli?.toolsEnabled !== undefined) return cli.toolsEnabled;
  // COMPAT(legacyMcpCliFlags): added in v0.18.2, remove after 2027-06-01.
  if (cli?.mcpEnabled === false || cli?.mcpInjectIntoAgents === false) return false;
  if (cli?.mcpInjectIntoAgents === true) return true;
  return undefined;
}

function resolveToolsEnabledFromPersisted(
  persisted: ReturnType<typeof loadPersistedConfig>,
): boolean {
  const explicit = persisted.daemon?.tools?.enabled;
  if (explicit !== undefined) return explicit;
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  const legacyMcp = persisted.daemon?.mcp;
  if (legacyMcp?.enabled === false || legacyMcp?.injectIntoAgents === false) return false;
  return true;
}

function resolveToolsConfig(
  cli: CliConfigOverrides | undefined,
  persisted: ReturnType<typeof loadPersistedConfig>,
): ResolvedDaemonToolsConfig {
  const enabled = resolveToolsEnabledFromCli(cli) ?? resolveToolsEnabledFromPersisted(persisted);
  return {
    enabled,
    groups: normalizeDaemonToolGroups(
      persisted.daemon?.tools?.groups,
      persisted.daemon?.browserTools?.enabled,
    ),
  };
}

/**
 * Both profile lists stay `undefined` when absent rather than defaulting to an
 * empty array: for terminal profiles that is what selects the built-in
 * defaults, so an empty array has to keep meaning "the user removed them all".
 * Agent profiles always carry the locked Bot Builder and seed Video Studio when none were saved;
 * see `resolveAgentProfiles`.
 */
function resolveProfileLists(
  persisted: ReturnType<typeof loadPersistedConfig>,
  env: NodeJS.ProcessEnv,
) {
  return {
    terminalProfiles: persisted.daemon?.terminalProfiles,
    agentProfiles: resolveAgentProfiles(persisted, env),
  };
}

/**
 * The Bot Builder is always present: it is inserted at the front when missing and replaced with the
 * canonical definition when its entry was tampered with. Every other saved profile, including
 * Video Studio, is kept exactly as the user saved it.
 */
function resolveAgentProfiles(
  persisted: ReturnType<typeof loadPersistedConfig>,
  env: NodeJS.ProcessEnv,
): AgentProfile[] | undefined {
  if (isBuiltinBotsDisabled(env)) return persisted.daemon?.agentProfiles;
  const provider = resolveBuiltinBotProvider(persisted);
  const builder = createBuiltinBotBuilderBot(provider);
  const saved = persisted.daemon?.agentProfiles;
  if (saved === undefined) return [createBuiltinVideoStudioBot(provider), builder];
  return saved.some((profile) => profile.id === BUILTIN_BOT_BUILDER_ID)
    ? saved.map((profile) => (profile.id === BUILTIN_BOT_BUILDER_ID ? builder : profile))
    : [builder, ...saved];
}

function isBuiltinBotsDisabled(env: NodeJS.ProcessEnv): boolean {
  const value = env.PASEO_BUILTIN_BOTS?.trim().toLowerCase();
  return value === "0" || value === "off" || value === "false";
}

/**
 * Claude when the host still runs it. `agents.providers` holds the runtime settings, where the
 * saved `enabled` flag does not appear, so that flag is read from `config.json` itself.
 */
function resolveBuiltinBotProvider(
  persisted: ReturnType<typeof loadPersistedConfig>,
): "claude" | "codex" {
  return readPersistedProviderEnabled(persisted.agents?.providers?.claude) === false
    ? "codex"
    : "claude";
}

function readPersistedProviderEnabled(settings: unknown): boolean | undefined {
  if (typeof settings !== "object" || settings === null) return undefined;
  const enabled = (settings as { enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
}

function resolveStaticLoadConfigSettings(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
  persisted: ReturnType<typeof loadPersistedConfig>,
) {
  const tools = resolveToolsConfig(cli, persisted);
  // COMPAT(legacyToolsConfig): added in v0.18.2, remove after 2027-06-01.
  const mcpEnabled =
    cli?.mcpEnabled ??
    (persisted.daemon?.tools?.enabled !== undefined ? true : persisted.daemon?.mcp?.enabled) ??
    true;
  return {
    tools,
    mcpEnabled,
    mcpInjectIntoAgents: tools.enabled,
    usageEnabled: resolveUsageEnabled(persisted),
    browserToolsEnabled: tools.groups.browser,
    autoArchiveAfterMerge: persisted.daemon?.autoArchiveAfterMerge ?? false,
    appendSystemPrompt: resolveAppendSystemPrompt(persisted),
    ...resolveProfileLists(persisted, env),
    hostnames: mergeHostnames([
      persisted.daemon?.hostnames,
      parseHostnamesEnv(env.PASEO_HOSTNAMES ?? env.PASEO_ALLOWED_HOSTS),
      cli?.hostnames,
    ]),
    trustedProxies: resolveTrustedProxiesConfig(env, persisted),
    appBaseUrl: env.PASEO_APP_BASE_URL ?? persisted.app?.baseUrl ?? DEFAULT_APP_BASE_URL,
  };
}

interface ResolveConfigFromPersistedOptions {
  env?: NodeJS.ProcessEnv;
  cli?: CliConfigOverrides;
  relayEnabledFallback?: boolean;
}

// Startup values, including authentication, never enter runtime settings resolution.
export type ResolvedDaemonSettings = Pick<
  PaseoDaemonConfig,
  | "corsAllowedOrigins"
  | "hostnames"
  | "trustedProxies"
  | "tools"
  | "mcpEnabled"
  | "mcpInjectIntoAgents"
  | "usageEnabled"
  | "browserToolsEnabled"
  | "git"
  | "autoArchiveAfterMerge"
  | "enableTerminalAgentHooks"
  | "appendSystemPrompt"
  | "terminalProfiles"
  | "agentProfiles"
  | "skillSelection"
  | "pluginsEnabled"
  | "plugins"
  | "relayEnabled"
  | "relayRequireProtectedSecurity"
  | "appBaseUrl"
  | "idleRuntimeCleanup"
  | "resumeOnStartup"
  | "resumePrompt"
  | "providerCatalogRefreshTimeoutMs"
  | "metadataGeneration"
  | "providerOverrides"
>;

export function resolveConfigFromPersisted(
  paseoHome: string,
  persisted: PersistedConfig,
  options?: ResolveConfigFromPersistedOptions,
): PaseoDaemonConfig {
  const env = configurationEnvironment(options?.env ?? process.env);
  const cli = options?.cli;
  const relayEnabledFallback =
    options?.relayEnabledFallback ?? persisted.daemon?.relay?.enabled === undefined;
  const { overrideControlledPaths, ...settings } = resolveReloadableConfig(persisted, options);
  const relay = resolveRelayConfig({
    env,
    persisted,
    cliRelayEnabled: cli?.relayEnabled,
    cliRelayUseTls: cli?.relayUseTls,
    enabledFallback: relayEnabledFallback,
  });
  const { openai, speech } = resolveSpeechConfig({ paseoHome, env, persisted });
  const voiceLlm = resolveVoiceLlmConfig(env, persisted);
  return {
    ...settings,
    listen: resolveListenAddress(env, cli, persisted),
    paseoHome,
    desktopManaged: env.PASEO_DESKTOP_MANAGED === "1",
    worktreesRoot: resolveWorktreesRoot(paseoHome, persisted),
    pluginRegistries: persisted.pluginRegistries,
    pluginRegistryUrl: env.PASEO_PLUGIN_REGISTRY,
    mcpDebug: env.MCP_DEBUG === "1",
    isDev: resolvePaseoNodeEnv(env) === "development",
    agentStoragePath: path.join(paseoHome, "agents"),
    agentClients: {},
    relayEnabledMutable: relay.enabledMutable,
    relayEndpoint: relay.endpoint,
    relayPublicEndpoint: relay.publicEndpoint,
    relayUseTls: relay.useTls,
    relayPublicUseTls: relay.publicUseTls,
    deprecatedConfigWarnings: collectDeprecatedConfigWarnings(env, persisted),
    webUi: resolveWebUiConfig(paseoHome, env, cli, persisted),
    auth: resolveAuthConfig(env, persisted),
    openai,
    speech,
    voiceLlmProvider: voiceLlm.provider,
    voiceLlmProviderExplicit: voiceLlm.providerExplicit,
    voiceLlmModel: voiceLlm.model,
    agentProviderSettings: extractAgentProviderSettings(settings.providerOverrides),
    log: resolveLogConfigFromEnv(env, persisted),
    configReload: {
      env: { ...env },
      cli: cli ? { ...cli } : undefined,
      overrideControlledPaths,
      relayEnabledFallback,
      startupPersisted: persisted,
    },
  };
}

export function resolveReloadableConfig(
  persisted: PersistedConfig,
  options?: ResolveConfigFromPersistedOptions,
): ResolvedDaemonSettings & { overrideControlledPaths: string[] } {
  const env = configurationEnvironment(options?.env ?? process.env);
  const cli = options?.cli;
  const relay = resolveRelayConfig({
    env,
    persisted,
    cliRelayEnabled: cli?.relayEnabled,
    cliRelayUseTls: cli?.relayUseTls,
    enabledFallback:
      options?.relayEnabledFallback ?? persisted.daemon?.relay?.enabled === undefined,
  });
  return {
    ...resolveStaticLoadConfigSettings(env, cli, persisted),
    corsAllowedOrigins: resolveCorsAllowedOrigins(env, persisted),
    git: resolveGitProcessConfig(env, persisted),
    enableTerminalAgentHooks: persisted.daemon?.enableTerminalAgentHooks ?? false,
    skillSelection: persisted.agents?.skills?.selection,
    pluginsEnabled: persisted.pluginsEnabled ?? false,
    plugins: persisted.plugins,
    relayEnabled: relay.enabled,
    relayRequireProtectedSecurity: relay.requireProtectedSecurity,
    idleRuntimeCleanup: persisted.agents?.idleRuntimeCleanup ?? true,
    ...resolveRestartRecoveryConfig(persisted.agents),
    providerCatalogRefreshTimeoutMs: persisted.agents?.catalogRefreshTimeoutMs,
    metadataGeneration: persisted.agents?.metadataGeneration,
    providerOverrides: extractProviderOverrides(
      persisted.agents?.providers as Record<string, unknown> | undefined,
    ),
    overrideControlledPaths: resolveOverrideControlledPaths(env, cli, persisted),
  };
}

export function loadConfig(
  paseoHome: string,
  options?: Omit<ResolveConfigFromPersistedOptions, "relayEnabledFallback">,
): PaseoDaemonConfig {
  const persisted = loadPersistedConfig(paseoHome);
  return resolveConfigFromPersisted(paseoHome, persisted, options);
}

function parsePositiveGitOverride(value: string | undefined): boolean {
  if (value === undefined) return false;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0;
}

function resolveOverrideControlledPaths(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
  persisted: PersistedConfig,
): string[] {
  return Array.from(
    new Set([
      ...resolveDaemonOverrideControlledPaths(env, cli),
      ...resolveLogOverrideControlledPaths(env),
      ...resolveSpeechOverrideControlledPaths(env, persisted),
    ]),
  ).sort();
}

function resolveDaemonOverrideControlledPaths(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
): string[] {
  return [
    ...resolveCoreDaemonOverridePaths(env, cli),
    ...resolveRelayOverridePaths(env, cli),
    ...resolveServiceAndWebUiOverridePaths(env, cli),
  ];
}

function resolveCoreDaemonOverridePaths(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
): string[] {
  const paths: string[] = [];
  if (cli?.listen !== undefined || env.PASEO_LISTEN !== undefined) {
    paths.push("daemon.listen");
  }
  if (cli?.toolsEnabled !== undefined) paths.push("daemon.tools.enabled");
  if (cli?.mcpEnabled !== undefined) paths.push("daemon.mcp.enabled");
  if (cli?.mcpInjectIntoAgents !== undefined) paths.push("daemon.mcp.injectIntoAgents");
  // Hostname sources append instead of replacing one another, so a launch value
  // does not prevent a persisted hostname edit from taking effect.
  if (parseTrustedProxiesEnv(env.PASEO_TRUSTED_PROXIES) !== undefined) {
    paths.push("daemon.trustedProxies");
  }
  if (parsePositiveGitOverride(env.PASEO_GIT_MAX_PROCESSES_PER_SECOND)) {
    paths.push("daemon.git.maxProcessesPerSecond");
  }
  if (
    parsePositiveGitOverride(env.PASEO_GIT_MAX_PROCESS_CONCURRENCY ?? env.PASEO_GIT_CONCURRENCY)
  ) {
    paths.push("daemon.git.maxProcessConcurrency");
  }
  if (env.PASEO_APP_BASE_URL !== undefined) paths.push("app.baseUrl");
  if (env.PASEO_PASSWORD?.trim()) paths.push("daemon.auth.password");
  return paths;
}

function resolveRelayOverridePaths(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
): string[] {
  const paths: string[] = [];
  if (cli?.relayEnabled !== undefined || parseBooleanEnv(env.PASEO_RELAY_ENABLED) !== undefined) {
    paths.push("daemon.relay.enabled");
  }
  if (env.PASEO_RELAY_ENDPOINT !== undefined) paths.push("daemon.relay.endpoint");
  if (env.PASEO_RELAY_PUBLIC_ENDPOINT !== undefined) {
    paths.push("daemon.relay.publicEndpoint");
  }
  if (
    cli?.relayUseTls !== undefined ||
    parseTlsEnv({ name: "PASEO_RELAY_USE_TLS", value: env.PASEO_RELAY_USE_TLS }) !== undefined
  ) {
    paths.push("daemon.relay.useTls");
  }
  if (
    parseTlsEnv({ name: "PASEO_RELAY_PUBLIC_USE_TLS", value: env.PASEO_RELAY_PUBLIC_USE_TLS }) !==
    undefined
  ) {
    paths.push("daemon.relay.publicUseTls");
  }
  return paths;
}

function resolveServiceAndWebUiOverridePaths(
  env: NodeJS.ProcessEnv,
  cli: CliConfigOverrides | undefined,
): string[] {
  const paths: string[] = [];
  if (cli?.webUiEnabled !== undefined || parseBooleanEnv(env.PASEO_WEB_UI_ENABLED) !== undefined) {
    paths.push("features.webUi.enabled");
  }
  if (env.PASEO_WEB_UI_DIST_DIR !== undefined) paths.push("features.webUi.distDir");
  return paths;
}

function resolveLogOverrideControlledPaths(env: NodeJS.ProcessEnv): string[] {
  const paths: string[] = [];
  if (parseLogLevelEnv(env.PASEO_LOG_LEVEL ?? env.PASEO_LOG) !== undefined) {
    paths.push("log.level");
  }
  if (parseLogFormatEnv(env.PASEO_LOG_FORMAT) !== undefined) paths.push("log.format");
  if (parseLogLevelEnv(env.PASEO_LOG_CONSOLE_LEVEL) !== undefined) {
    paths.push("log.console.level");
  }
  if (parseLogFormatEnv(env.PASEO_LOG_CONSOLE_FORMAT) !== undefined) {
    paths.push("log.console.format");
  }
  if (parseLogLevelEnv(env.PASEO_LOG_FILE_LEVEL) !== undefined) paths.push("log.file.level");
  if (nonEmptyEnv(env.PASEO_LOG_FILE_PATH) !== undefined) paths.push("log.file.path");
  if (nonEmptyEnv(env.PASEO_LOG_FILE_ROTATE_SIZE) !== undefined) {
    paths.push("log.file.rotate.maxSize");
  }
  if (parsePositiveIntegerEnv(env.PASEO_LOG_FILE_ROTATE_COUNT) !== undefined) {
    paths.push("log.file.rotate.maxFiles");
  }
  return paths;
}

function resolveSpeechOverrideControlledPaths(
  env: NodeJS.ProcessEnv,
  persisted: PersistedConfig,
): string[] {
  const paths = Object.keys(readSpeechSettings(persisted, env).envOverrides);
  if (env.PASEO_VOICE_LLM_PROVIDER !== undefined) paths.push("features.voiceMode.llm.provider");
  if (env.PASEO_LOCAL_MODELS_DIR !== undefined) paths.push("providers.local.modelsDir");
  return paths;
}

function resolveRestartRecoveryConfig(agents: PersistedConfig["agents"]) {
  return {
    resumeOnStartup: agents?.resumeOnStartup ?? false,
    resumePrompt: agents?.resumePrompt ?? "Resume working.",
  };
}
