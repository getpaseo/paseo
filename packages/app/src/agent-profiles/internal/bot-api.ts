import { createPaseoApi, type PaseoBotActions } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useMemo } from "react";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";

export function getBotApi(client: DaemonClient | null): PaseoBotActions | null {
  return client ? createPaseoApi(client).bots : null;
}

export function useBotApi(serverId: string | null | undefined): PaseoBotActions | null {
  const client = useHostRuntimeClient(serverId ?? "");
  const supported = useHostFeature(serverId, "botEnhancements");
  return useMemo(() => (supported ? getBotApi(client) : null), [client, supported]);
}
