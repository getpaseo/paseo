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
  antigravity: {
    resume: "agy --resume {sessionId}",
  },
  codex: {
    resume: "codex resume {sessionId}",
  },
  claude: {
    resume: "claude --resume {sessionId}",
  },
  copilot: {
    resume: "copilot --resume={sessionId}",
  },
  cursor: {
    resume: "cursor-agent --resume {sessionId}",
  },
  grok: {
    resume: "grok --resume {sessionId}",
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

const PLUGIN_PERSISTENCE_PREFIX = "plugin:";

function extractNativeSessionId(sessionId: string): string | null {
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith(PLUGIN_PERSISTENCE_PREFIX)) {
    return trimmed;
  }
  try {
    const parsed = JSON.parse(trimmed.slice(PLUGIN_PERSISTENCE_PREFIX.length)) as {
      data?: Record<string, unknown>;
    };
    const data = parsed?.data;
    if (!data || typeof data !== "object") return null;
    for (const key of ["sessionId", "conversationId"] as const) {
      const value = data[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => vars[key] ?? "");
}

export function buildProviderCommand(input: {
  provider: string;
  id: ProviderCommandId;
  sessionId: string;
}): string | null {
  const template = PROVIDER_COMMAND_TEMPLATES[input.provider]?.[input.id] ?? null;
  if (!template) {
    return null;
  }
  const nativeSessionId = extractNativeSessionId(input.sessionId);
  if (!nativeSessionId) {
    return null;
  }
  return renderTemplate(template, { sessionId: nativeSessionId });
}
