import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

/** The id the in-memory sync host announces in its server info. */
export const SYNC_HOST_ID = "sync-test-host";

/** Puts `client` behind the app's host runtime, as a paired host would be. Returns the removal. */
export async function addSyncHost(client: DaemonClient): Promise<() => Promise<void>> {
  const runtime = getHostRuntimeStore();
  await runtime.upsertDirectConnection({
    serverId: SYNC_HOST_ID,
    endpoint: "localhost:1",
    existingClient: client,
  });
  return () => runtime.removeHost(SYNC_HOST_ID);
}
