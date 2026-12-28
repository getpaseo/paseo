import type { AgentHookActivityState, AgentHookProvider } from "../agent-hook-installer.js";
import { type ClaudeSettings, claudeSettingsFormat } from "./claude-settings.js";

const CLAUDE_EVENT_STATES: Record<string, AgentHookActivityState> = {
  UserPromptSubmit: "running",
  PostToolUse: "running",
  Stop: "idle",
  StopFailure: "idle",
  SessionEnd: "idle",
};

export const claudeAgentHookProvider: AgentHookProvider<ClaudeSettings> = {
  id: "claude",
  events: [
    { event: "UserPromptSubmit" },
    { event: "Stop" },
    { event: "StopFailure" },
    { event: "SessionEnd" },
    { event: "Notification" },
    { event: "PostToolUse" },
  ],
  install: {
    kind: "config-file",
    configDir: ".claude",
    configFile: "settings.json",
    configDirEnvOverride: "CLAUDE_CONFIG_DIR",
    hookMarker: "hooks claude",
    format: claudeSettingsFormat,
  },
  async resolveActivity({ event, input }) {
    if (event === "Notification") {
      const raw = input.isTTY ? null : await input.read();
      return waitsForUser(raw) ? "needs-input" : null;
    }

    return CLAUDE_EVENT_STATES[event] ?? null;
  },
};

function waitsForUser(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const notification = JSON.parse(raw) as unknown;
    if (!notification || typeof notification !== "object") return false;
    const payload = notification as { notification_type?: unknown };
    return (
      payload.notification_type === "idle_prompt" ||
      payload.notification_type === "permission_prompt"
    );
  } catch {
    return false;
  }
}
