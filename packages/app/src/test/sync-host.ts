import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { DaemonClientCore } from "@getpaseo/client/internal/daemon-client-core";
import type { SyncTestHost } from "../../../server/src/server/sync/test-utils/host";

// The daemon side of app sync tests is the server's own sync code: `handleSyncRequest` and its
// backends, served over the in-memory transport a real `DaemonClient` connects to.
export { createMemoryCollectionBackend } from "../../../server/src/server/sync";
export {
  createDirectoryBackend,
  createDirectorySource,
  type DirectoryAgent,
  TestDirectory,
} from "../../../server/src/server/sync/test-utils/directory";
export {
  createSyncTestHost,
  type SyncTestConnection,
  type SyncTestHost,
  type SyncTestRoute,
  syncRoute,
} from "../../../server/src/server/sync/test-utils/host";
export {
  createMemoryTimelineStore,
  createTimelineBackend,
  TestTimeline,
  type TimelineBackend,
  timelineReducer,
} from "../../../server/src/server/sync/test-utils/timeline";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/**
 * A real client of `host`. Reconnect stays enabled so a dropped transport preserves subscriptions.
 * The long retry delay lets tests reconnect explicitly by calling `connect()`. By default it validates
 * messages against the daemon's schemas, as the app does. Resources that exist only in tests pass
 * `validate: false`.
 */
export async function connectDaemonClient<TSession>(
  host: SyncTestHost<TSession>,
  session: TSession,
  options: { validate?: boolean; syncBackoff?: { initialMs: number; maxMs: number } } = {},
): Promise<DaemonClient> {
  const Client = options.validate === false ? DaemonClientCore : DaemonClient;
  const client = new Client({
    url: "ws://sync-test.invalid",
    clientId: "app-sync-test",
    transportFactory: host.transportFactory(session),
    reconnect: { enabled: true, baseDelayMs: 60_000, maxDelayMs: 60_000 },
    livenessHeartbeat: false,
    logger: silent,
    syncBackoff: options.syncBackoff ?? { initialMs: 20, maxMs: 40 },
  });
  await client.connect();
  return client;
}

/** Lets requests, answers and live updates already in flight land. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** The `sync` metadata of every `<prefix>.sync.response` the host sent, in order. */
export function syncAnswers<TSession>(host: SyncTestHost<TSession>, prefix: string) {
  return host.connections.flatMap((connection) =>
    connection.sent
      .filter((message) => message.type === `${prefix}.sync.response`)
      .map((message) => {
        const { sync, error } = (
          message as unknown as { payload: { sync?: { mode: string }; error: string | null } }
        ).payload;
        return error ? "error" : (sync?.mode ?? "none");
      }),
  );
}

/** Every `<prefix>.sync.request` the host received, in order. */
export function syncRequests<TSession>(host: SyncTestHost<TSession>, prefix: string) {
  return host.received(`${prefix}.sync.request`) as unknown as Array<{
    args: unknown;
    subscribe?: object;
    sync?: { epoch: string; afterSeq: number };
    page?: { direction: string; cursor?: number; limit?: number };
  }>;
}
