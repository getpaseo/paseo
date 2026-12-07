import { useCallback, useEffect, useState } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

/** One interested desktop reader. Suggestions never become input until explicitly accepted. */
export function useNativeComposerSuggestion(input: {
  client: DaemonClient | null;
  agentId: string;
  enabled: boolean;
  connected: boolean;
  provider: string | null;
}) {
  const { client, agentId, enabled, connected, provider } = input;
  const [suggestion, setSuggestion] = useState<string | null>(null);
  useEffect(() => {
    setSuggestion(null);
    if (
      !client ||
      !enabled ||
      !connected ||
      (provider !== "claude" && provider !== "codex") ||
      client.getLastServerInfoMessage()?.features?.nativeComposerSuggestions !== true
    )
      return;
    const reader = crypto.randomUUID();
    let disposed = false;
    let registered = false;
    let registering = false;
    const register = async () => {
      if (disposed || registered || registering) return;
      registering = true;
      try {
        registered = await client.setAgentComposerSuggestions(agentId, reader, true);
      } catch {
        /* A disconnected or older host leaves the normal composer usable. */
      } finally {
        registering = false;
      }
      if (disposed) void client.setAgentComposerSuggestions(agentId, reader, false).catch(() => {});
    };
    const unlisten = client.on("agent.composer_suggestion", (event) => {
      if (!disposed && event.payload.agentId === agentId)
        setSuggestion(event.payload.suggestion?.text ?? null);
    });
    const unlistenUpdates = client.on("agent_update", () => {
      void register();
    });
    const unlistenTurns = client.on("agent_stream", (event) => {
      if (event.payload.agentId === agentId && event.payload.event.type === "turn_started") {
        setSuggestion(null);
        registered = false;
        void register();
      }
    });
    void register();
    return () => {
      disposed = true;
      unlisten();
      unlistenUpdates();
      unlistenTurns();
      void client.setAgentComposerSuggestions(agentId, reader, false).catch(() => {});
    };
  }, [agentId, client, enabled, connected, provider]);
  const dismiss = useCallback(() => setSuggestion(null), []);
  return { suggestion, dismiss };
}
