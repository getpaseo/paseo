import { useCallback } from "react";

import type { DaemonServerInfo } from "@/stores/session-store";
import { useSessionStore } from "@/stores/session-store";
import { getVoiceReadinessState } from "@/utils/server-info-capabilities";

/**
 * Dictation capture runs locally, so offline or not-yet-known host state does not block Start.
 * Only an explicit host capability disabling dictation blocks it.
 */
export function isDictationReadyForServerInfo(
  serverInfo: DaemonServerInfo | null | undefined,
): boolean {
  const dictation = getVoiceReadinessState({
    serverInfo,
    mode: "dictation",
  });
  return dictation?.enabled !== false;
}

export function useIsDictationReady({ serverId }: { serverId: string }): boolean {
  return useSessionStore(
    useCallback(
      (state) => isDictationReadyForServerInfo(state.sessions[serverId]?.serverInfo),
      [serverId],
    ),
  );
}
