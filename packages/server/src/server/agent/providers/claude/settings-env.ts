import { readFile } from "node:fs/promises";
import path from "node:path";
import { claudeConfigDir } from "./project-dir.js";

/**
 * The `env` block of `$CLAUDE_CONFIG_DIR/settings.json` (normally `~/.claude/settings.json`).
 *
 * Paseo launches Claude Code with no setting sources so the host's skills, CLAUDE.md, plugins,
 * and hooks stay out of the agent. That also stops the CLI from reading `env`, which is where
 * `ccswitch` stores its provider switch (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
 * `ANTHROPIC_DEFAULT_*_MODEL`, ...). The keys are forwarded here instead, as plain process env
 * on the SDK launch, so nothing else from the file is loaded.
 *
 * Only string values count. A missing, unreadable, or invalid file reads as no overrides.
 */
export async function readClaudeSettingsEnv(
  env: NodeJS.ProcessEnv,
  configDir: string = claudeConfigDir(env),
): Promise<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(configDir, "settings.json"), "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const block = (parsed as Record<string, unknown>).env;
  if (!block || typeof block !== "object" || Array.isArray(block)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}
