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
 * A provider's daemon config entry. Daemon config passes provider entries through, so `extends`
 * and `env` arrive untyped and are read defensively.
 */
export type ProviderCommandConfig = Record<string, unknown>;
export type ProviderCommandProviders =
  | Record<string, ProviderCommandConfig | undefined>
  | undefined;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

/**
 * Walks a derived provider's `extends` chain to the first provider with a template.
 * Env applies base-first, so the derived profile's values win. Without its env
 * (CLAUDE_CONFIG_DIR, for example) the CLI reads another config dir and cannot find the session.
 */
function resolveTemplate(input: {
  provider: string;
  id: ProviderCommandId;
  providers?: Record<string, ProviderCommandConfig | undefined>;
}): { template: string; env: Record<string, string> } | null {
  const chain: Record<string, string>[] = [];
  const seen = new Set<string>();
  let current: string | undefined = input.provider;
  while (current && !seen.has(current)) {
    seen.add(current);
    const config: ProviderCommandConfig | undefined = input.providers?.[current];
    chain.unshift(readEnv(config?.env));
    const template = PROVIDER_COMMAND_TEMPLATES[current]?.[input.id];
    if (template) {
      const env: Record<string, string> = {};
      for (const entry of chain) Object.assign(env, entry);
      return { template, env };
    }
    current = typeof config?.extends === "string" ? config.extends : undefined;
  }
  return null;
}

export function buildProviderCommand(input: {
  provider: string;
  id: ProviderCommandId;
  sessionId: string;
  providers?: Record<string, ProviderCommandConfig | undefined>;
}): string | null {
  const resolved = resolveTemplate(input);
  if (!resolved) {
    return null;
  }
  const command = renderTemplate(resolved.template, { sessionId: input.sessionId });
  const envPrefix = Object.entries(resolved.env).map(
    ([name, value]) => `${name}=${shellQuote(value)}`,
  );
  return [...envPrefix, command].join(" ");
}
