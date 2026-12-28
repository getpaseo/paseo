import { useCallback } from "react";

import { useSessionStore } from "@/stores/session-store";
import { getVoiceReadinessState } from "@/utils/server-info-capabilities";

export function useIsDictationReady({ serverId }: { serverId: string }): boolean {
  const dictationCapabilityEnabled = useSessionStore(
    useCallback(
      (state) => {
        const serverInfo = state.sessions[serverId]?.serverInfo ?? null;
        return (
          getVoiceReadinessState({
            serverInfo,
            mode: "dictation",
          })?.enabled ?? null
        );
      },
      [serverId],
    ),
  );

  // Offline local capture stays allowed unless host config explicitly disables dictation.
  return dictationCapabilityEnabled !== false;
}
