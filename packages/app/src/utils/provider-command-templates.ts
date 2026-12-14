export type ProviderCommandId = "resume";

/**
 * Declarative command templates for provider-native CLIs.
 *
 * Note: these are NOT Paseo agent IDs. They take provider-native session IDs.
 * Example placeholders:
 * - {sessionId}
 */
export const PROVIDER_COMMAND_TEMPLATES: Record<
  string,
  Partial<Record<ProviderCommandId, string>>
> = {
  codex: {
    resume: "codex resume {sessionId}",
  },
  claude: {
    resume: "claude --resume {sessionId}",
  },
  hermes: {
    resume: "hermes --resume {sessionId}",
  },
  pi: {
    resume: "pi --session {sessionId}",
  },
  omp: {
    resume: "omp --session {sessionId}",
  },
  opencode: {
    resume: "opencode --session {sessionId}",
  },
};

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => vars[key] ?? "");
}

/**
 * A provider's daemon config entry. Daemon config passes provider entries through, so `extends`,
 * `command`, and `env` arrive untyped and are read defensively.
 */
export type ProviderCommandConfig = Record<string, unknown>;
export type ProviderCommandProviders =
  | Record<string, ProviderCommandConfig | undefined>
  | undefined;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_POSITIONAL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$(?!\s)/;

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function readEnv(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] =>
        ENV_NAME_PATTERN.test(entry[0]) && typeof entry[1] === "string",
    ),
  );
}

function isAgyAcpConfig(config: ProviderCommandConfig | undefined): boolean {
  if (!config || config.type !== "acp") return false;
  if (!Array.isArray(config.command) || config.command.length === 0) return false;
  const binary = config.command[0];
  if (typeof binary !== "string") return false;
  const base = binary.split(/[\\/]/).pop()?.toLowerCase();
  return base === "agy" || base === "agy.exe" || base === "agy.cmd";
}

function antigravityConversationId(handle: string, storedPersistence: unknown): string | null {
  let persisted = storedPersistence;
  if (persisted === undefined && handle.startsWith("plugin:")) {
    try {
      persisted = JSON.parse(handle.slice("plugin:".length));
    } catch {
      return null;
    }
  }
  if (persisted !== undefined) {
    const persistence = persisted as {
      version?: unknown;
      data?: { sessionId?: unknown; conversationId?: unknown };
    } | null;
    if (!persistence || persistence.version !== 1) return null;
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    const nativeId = persistence.data?.sessionId ?? persistence.data?.conversationId;
    // The ID is pasted into a shell as a positional argument.
    return typeof nativeId === "string" && SAFE_POSITIONAL_ID_PATTERN.test(nativeId)
      ? nativeId
      : null;
  }
  return null;
}

/**
 * Walks a derived provider's `extends` chain to the first provider with a template.
 * Env applies base-first, so the derived profile's values win. Without its env
 * (CLAUDE_CONFIG_DIR, for example) the CLI reads another config dir and cannot find the session.
 */
function resolveTemplate(input: {
  provider: string;
  id: ProviderCommandId;
  providers?: ProviderCommandProviders;
}): {
  template: string;
  env: Record<string, string>;
  kind: "standard" | "antigravity-plugin" | "antigravity-acp";
} | null {
  const chain: Record<string, string>[] = [];
  const seen = new Set<string>();
  let current: string | undefined = input.provider;
  while (current && !seen.has(current)) {
    seen.add(current);
    const config: ProviderCommandConfig | undefined = input.providers?.[current];
    chain.unshift(readEnv(config?.env));
    if (current === "antigravity" && input.id === "resume") {
      const env: Record<string, string> = {};
      for (const entry of chain) Object.assign(env, entry);
      return { template: "agy --conversation {sessionId}", env, kind: "antigravity-plugin" };
    }
    if (isAgyAcpConfig(config) && input.id === "resume") {
      const env: Record<string, string> = {};
      for (const entry of chain) Object.assign(env, entry);
      return { template: "agy --conversation {sessionId}", env, kind: "antigravity-acp" };
    }
    const template = PROVIDER_COMMAND_TEMPLATES[current]?.[input.id];
    if (template) {
      const env: Record<string, string> = {};
      for (const entry of chain) Object.assign(env, entry);
      return { template, env, kind: "standard" };
    }
    current = typeof config?.extends === "string" ? config.extends : undefined;
  }
  return null;
}

export function resolveProviderResumeSessionId(agent: {
  provider: string;
  runtimeInfo?: { sessionId?: string | null } | null;
  persistence?: {
    sessionId?: string | null;
    metadata?: { pluginProviderPersistence?: unknown } | null;
  } | null;
}): string | null {
  if (agent.provider === "antigravity") {
    return agent.persistence?.sessionId ?? null;
  }
  if (agent.persistence?.metadata?.pluginProviderPersistence !== undefined) {
    return agent.persistence.sessionId ?? agent.runtimeInfo?.sessionId ?? null;
  }
  return agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
}

export function buildProviderCommand(input: {
  provider: string;
  id: ProviderCommandId;
  sessionId: string;
  providers?: ProviderCommandProviders;
  pluginPersistence?: unknown;
}): string | null {
  const resolved = resolveTemplate(input);
  if (!resolved) {
    return null;
  }
  let sessionId: string | null = input.sessionId;
  if (resolved.kind === "antigravity-plugin") {
    sessionId = antigravityConversationId(input.sessionId, input.pluginPersistence);
  } else if (resolved.kind === "antigravity-acp") {
    sessionId =
      antigravityConversationId(input.sessionId, input.pluginPersistence) ??
      (SAFE_POSITIONAL_ID_PATTERN.test(input.sessionId) ? input.sessionId : null);
  }
  if (!sessionId) {
    return null;
  }
  const command = renderTemplate(resolved.template, { sessionId });
  const envPrefix = Object.entries(resolved.env).map(
    ([name, value]) => `${name}=${shellQuote(value)}`,
  );
  return [...envPrefix, command].join(" ");
}
