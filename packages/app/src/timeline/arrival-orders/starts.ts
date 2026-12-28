import { type CachedTimeline, ReplicaCache } from "@/runtime/replica-cache";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "@/runtime/replica-cache/row-store-schema";
import { createSqliteReplicaRowStore } from "@/runtime/replica-cache/row-store-sqlite";
import { createNodeSqliteDriver } from "@/runtime/replica-cache/row-store-sqlite.test-driver";
import { AGENT_ID, type RecordedDaemon } from "./daemon";
import { type Move, type SavedCopy, savedAfter, type Start } from "./simulation";

const SERVER_ID = "saved-copies";
const disk = new ReplicaCache(
  createSqliteReplicaRowStore(createNodeSqliteDriver(), REPLICA_ROW_STORE_SCHEMA_VERSION),
  { clearLegacyCache: async () => undefined },
);
disk.setHosts([SERVER_ID]);
const reopened = new Map<string, Promise<CachedTimeline>>();

/** The copy as the app reads it back on its next launch, through its real cache. */
export function reopen(timeline: CachedTimeline): Promise<CachedTimeline> {
  const key = JSON.stringify(timeline);
  const known = reopened.get(key);
  if (known) return known;
  const read = (async () => {
    disk.commitTimeline(SERVER_ID, AGENT_ID, timeline);
    const copy = await disk.readTimeline(SERVER_ID, AGENT_ID);
    if (!copy) throw new Error("The app could not read back what it saved");
    return copy;
  })();
  reopened.set(key, read);
  return read;
}

/** Every state the app can be in when it starts to miss events of this exchange. */
export async function everyStart(daemon: RecordedDaemon): Promise<Start[]> {
  const starts: Start[] = [];
  for (let eventCount = 0; eventCount <= daemon.events.length; eventCount += 1) {
    starts.push({ kind: "first open", eventCount, device: "browser" });
    starts.push({ kind: "first open", eventCount, device: "phone" });
    starts.push({ kind: "reconnect", eventCount });
    const copies = await copiesSavedAt(daemon, eventCount);
    for (const copy of copies) starts.push({ kind: "reload", eventCount, copy });
    const interrupted = await copySavedBeforeItsCatchUp(daemon, eventCount, copies);
    if (interrupted) {
      starts.push({ kind: "reload", eventCount: eventCount + 2, copy: interrupted });
    }
  }
  return starts;
}

/** The copies an app that has everything can hold: it streamed the rows, or loaded them. */
export async function copiesSavedAt(
  daemon: RecordedDaemon,
  eventCount: number,
): Promise<SavedCopy[]> {
  const attach: Move[] = ["subscribe answer", "page"];
  const follow = Array.from({ length: eventCount }, (): Move => "next event");
  const row = daemon.headAfter(eventCount);
  const streamed = await savedAfter(
    daemon,
    { kind: "first open", eventCount: 0, device: "browser" },
    [...attach, ...follow],
  );
  const loaded = await savedAfter(
    daemon,
    { kind: "first open", eventCount, device: "browser" },
    attach,
  );
  return distinctCopies([
    { timeline: streamed, how: `rows up to ${row}, streamed live` },
    { timeline: loaded, how: `rows up to ${row}, loaded as a page` },
  ]);
}

/** The app reloaded, missed one event, showed the next one live, and closed before its page. */
async function copySavedBeforeItsCatchUp(
  daemon: RecordedDaemon,
  eventCount: number,
  copies: readonly SavedCopy[],
): Promise<SavedCopy | null> {
  if (copies.length === 0 || eventCount + 2 > daemon.events.length) return null;
  const timeline = await savedAfter(daemon, { kind: "reload", eventCount, copy: copies[0] }, [
    "next event",
    "subscribe answer",
    "next event",
  ]);
  const [copy] = await distinctCopies([
    {
      timeline,
      how: `rows up to ${daemon.headAfter(eventCount)}, plus one later event shown before its catch-up`,
    },
  ]);
  return copy ?? null;
}

async function distinctCopies(
  candidates: readonly { timeline: CachedTimeline | null; how: string }[],
): Promise<SavedCopy[]> {
  const copies = new Map<string, SavedCopy>();
  for (const { timeline, how } of candidates) {
    if (!timeline) continue;
    const copy = await reopen(timeline);
    const key = JSON.stringify(copy);
    if (!copies.has(key)) copies.set(key, { timeline: copy, how });
  }
  return [...copies.values()];
}
