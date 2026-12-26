import { TimelineDeliveryHistory } from "../../timeline-delivery.js";
import { writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import { join } from "node:path";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type {
  AgentPersistenceHandle,
  AgentSession,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../../agent-sdk-types.js";
import { AgentManager, type AgentManagerEvent } from "../../agent-manager.js";
import { AgentTimeline } from "../../timeline/index.js";
import { OmpAgentClient } from "./agent.js";
import { parseOmpMountNotice } from "./mount-notice.js";
import type { OmpRuntimeEvent } from "./rpc-types.js";
import { FakeOmp } from "./test-utils/fake-omp.js";

const AGENT_ID = "8b0c7a52-6f4e-4c4b-9f55-6a5f0f2f6b11";
const BROWSER_AND_LINEAR = "xd://: mounted browser, mcp__linear__search";

type NoticeLevel = "info" | "warning" | "error";

function notice(
  message: string,
  options: { level?: NoticeLevel; source?: string | null } = {},
): OmpRuntimeEvent {
  const source = options.source === undefined ? "xdev" : options.source;
  return {
    type: "notice",
    level: options.level ?? "info",
    message,
    ...(source === null ? {} : { source }),
  };
}

function notifications(items: readonly AgentTimelineItem[]): string[] {
  return items.flatMap((item) => (item.type === "notification" ? [item.message] : []));
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function writeSessionFile(): Promise<string> {
  const directory = await createTempDir("paseo-omp-mount-notice-");
  cleanups.push(() => removeTempDir(directory));
  const sessionFile = join(directory, "session.jsonl");
  const entries = [
    { type: "session", id: "root", parentId: null },
    { type: "message", id: "u1", parentId: "root", message: { role: "user", content: "hi" } },
  ];
  await writeFile(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n"), "utf8");
  return sessionFile;
}

function persistenceHandle(sessionFile: string): AgentPersistenceHandle {
  return {
    provider: "omp",
    sessionId: "omp-session",
    nativeHandle: sessionFile,
    metadata: { cwd: process.cwd() },
  };
}

async function drain(history: AsyncGenerator<AgentStreamEvent>): Promise<void> {
  for await (const _event of history) {
    // Consumed the way the manager seeds a projection.
  }
}

async function closeQuietly(manager: AgentManager, agentId: string): Promise<void> {
  await manager.closeAgent(agentId).catch(() => undefined);
}

/** One Paseo agent whose OMP process the daemon relaunches, as idle collection and reload do. */
class MountNoticeHarness {
  readonly omp = new FakeOmp();
  readonly client = new OmpAgentClient({ logger: createTestLogger(), runtime: this.omp });
  private readonly events: AgentStreamEvent[] = [];
  private session: AgentSession | null = null;

  constructor(private readonly sessionFile: string) {}

  handle(): AgentPersistenceHandle {
    return persistenceHandle(this.sessionFile);
  }

  async relaunch(): Promise<void> {
    await this.session?.close();
    const session = await this.client.resumeSession(this.handle(), undefined, {
      agentId: AGENT_ID,
    });
    this.session = session;
    session.subscribe((event) => this.events.push(event));
    cleanups.push(() => session.close());
  }

  async announce(event: OmpRuntimeEvent | string): Promise<void> {
    this.omp.latestSession().emit(typeof event === "string" ? notice(event) : event);
    await waitForImmediate();
  }

  async readHistory(): Promise<void> {
    if (!this.session) throw new Error("No OMP session");
    await drain(this.session.streamHistory());
  }

  async readArchivedHistory(agentId = AGENT_ID): Promise<void> {
    const history = await this.client.resumeSession(
      this.handle(),
      undefined,
      { agentId },
      {
        purpose: "history",
      },
    );
    await drain(history.streamHistory());
    await history.close();
  }

  notifications(): string[] {
    return notifications(
      this.events.flatMap((event) => (event.type === "timeline" ? [event.item] : [])),
    );
  }
}

async function harness(): Promise<MountNoticeHarness> {
  const omp = new MountNoticeHarness(await writeSessionFile());
  await omp.relaunch();
  return omp;
}

describe("parseOmpMountNotice", () => {
  test("reads mounted and unmounted devices", () => {
    expect(parseOmpMountNotice(notice("xd://: mounted a, b; unmounted c"))).toEqual({
      mounted: ["a", "b"],
      unmounted: ["c"],
    });
  });

  test("accepts OMP builds that omit the notice source", () => {
    expect(parseOmpMountNotice(notice("xd://: unmounted a", { source: null }))).toEqual({
      mounted: [],
      unmounted: ["a"],
    });
  });

  test("leaves other notices alone", () => {
    expect(parseOmpMountNotice(notice(BROWSER_AND_LINEAR, { source: "btw" }))).toBeNull();
    expect(parseOmpMountNotice(notice(BROWSER_AND_LINEAR, { level: "warning" }))).toBeNull();
    expect(parseOmpMountNotice(notice(BROWSER_AND_LINEAR, { level: "error" }))).toBeNull();
    expect(parseOmpMountNotice(notice("xd://: rescanned devices"))).toBeNull();
    expect(parseOmpMountNotice(notice("xd://: mounted a, "))).toBeNull();
    expect(parseOmpMountNotice(notice("Session saved"))).toBeNull();
  });
});

describe("OMP xd:// mount notices", () => {
  test("retaining announced mounts does not retain closed OMP sessions", () => {
    const fixture = fileURLToPath(new URL("./test-utils/mount-notice-memory.ts", import.meta.url));
    const output = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", fixture], {
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(JSON.parse(output)).toEqual({
      closedWithoutNoticeRetained: false,
      closedWithNoticeRetained: false,
      noticesAfterRelaunch: 1,
    });
  });

  test("a relaunched OMP process does not repeat a mount set the timeline already shows", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);

    await omp.relaunch();
    await omp.announce(BROWSER_AND_LINEAR);
    await omp.relaunch();
    await omp.announce("xd://: mounted mcp__linear__search");
    await omp.announce("xd://: mounted browser");

    expect(omp.notifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("a changed mount set is shown as OMP reported it", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);

    await omp.relaunch();
    const withGithub = "xd://: mounted browser, mcp__linear__search, mcp__github__search";
    await omp.announce(withGithub);
    await omp.announce("xd://: unmounted browser");
    await omp.relaunch();
    await omp.announce("xd://: unmounted browser");

    expect(omp.notifications()).toEqual([
      BROWSER_AND_LINEAR,
      withGithub,
      "xd://: unmounted browser",
    ]);
  });

  test("a device mounted again after an unmount is shown", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);
    await omp.announce("xd://: unmounted browser");
    await omp.announce("xd://: mounted browser");

    expect(omp.notifications()).toEqual([
      BROWSER_AND_LINEAR,
      "xd://: unmounted browser",
      "xd://: mounted browser",
    ]);
  });

  test("identical ordinary notices are all shown", async () => {
    const omp = await harness();
    await omp.announce(notice("Session saved", { source: "session-persistence" }));
    await omp.relaunch();
    await omp.announce(notice("Session saved", { source: "session-persistence" }));
    await omp.announce(notice(BROWSER_AND_LINEAR, { source: "btw-history" }));
    await omp.announce(notice(BROWSER_AND_LINEAR, { source: "btw-history" }));

    expect(omp.notifications()).toEqual([
      "Session saved",
      "Session saved",
      BROWSER_AND_LINEAR,
      BROWSER_AND_LINEAR,
    ]);
  });

  test("identical xd:// warnings and errors are all shown", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);
    for (const level of ["warning", "error"] as const) {
      await omp.announce(notice(BROWSER_AND_LINEAR, { level }));
      await omp.relaunch();
      await omp.announce(notice(BROWSER_AND_LINEAR, { level }));
    }

    expect(omp.notifications()).toEqual([
      BROWSER_AND_LINEAR,
      BROWSER_AND_LINEAR,
      BROWSER_AND_LINEAR,
      BROWSER_AND_LINEAR,
      BROWSER_AND_LINEAR,
    ]);
  });

  test("reading history keeps mounts earlier sessions showed", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);

    await omp.relaunch();
    await omp.readHistory();
    await omp.announce(BROWSER_AND_LINEAR);

    expect(omp.notifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("reading history keeps mounts the current session already showed", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);
    await omp.readHistory();

    await omp.relaunch();
    await omp.announce(BROWSER_AND_LINEAR);

    expect(omp.notifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("reading archived history preserves announced mounts", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);

    await omp.readArchivedHistory();
    await omp.relaunch();
    await omp.announce(BROWSER_AND_LINEAR);

    expect(omp.notifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("reading another agent's history of the same session file keeps this agent's mounts", async () => {
    const omp = await harness();
    await omp.announce(BROWSER_AND_LINEAR);

    await omp.readArchivedHistory("2d1e4f7a-0c3b-4d8e-a9f6-5b7c8d9e0f12");
    await omp.relaunch();
    await omp.announce(BROWSER_AND_LINEAR);

    expect(omp.notifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("a notice nobody received does not hide the next one", async () => {
    const omp = new MountNoticeHarness(await writeSessionFile());
    const unobserved = await omp.client.resumeSession(omp.handle(), undefined, {
      agentId: AGENT_ID,
    });
    cleanups.push(() => unobserved.close());
    await omp.announce(BROWSER_AND_LINEAR);
    await unobserved.close();

    await omp.relaunch();
    await omp.announce(BROWSER_AND_LINEAR);

    expect(omp.notifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("an observer sees a remount after the timeline owner unsubscribes", async () => {
    const omp = new FakeOmp();
    const client = new OmpAgentClient({ logger: createTestLogger(), runtime: omp });
    const session = await client.createSession({ provider: "omp", cwd: process.cwd() });
    cleanups.push(() => session.close());
    const items: AgentTimelineItem[] = [];
    session.subscribe((event) => {
      if (event.type === "timeline") items.push(event.item);
    });
    const mount = "xd://: mounted browser";
    const unmount = "xd://: unmounted browser";
    omp.latestSession().emit(notice(mount));
    await expect.poll(() => notifications(items), { timeout: 10_000 }).toEqual([mount]);
    const owned: AgentTimelineItem[] = [];
    const release = session.subscribe(
      (event) => {
        if (event.type === "timeline") owned.push(event.item);
      },
      { timelineOwner: true },
    );
    omp.latestSession().emit(notice(unmount));
    await expect.poll(() => notifications(owned), { timeout: 10_000 }).toEqual([unmount]);
    expect(notifications(items)).toEqual([mount, unmount]);
    release();
    omp.latestSession().emit(notice(mount));
    omp.latestSession().emit(notice(mount));
    omp.latestSession().emit(notice("Session saved", { source: null }));
    await expect
      .poll(() => notifications(items), { timeout: 10_000 })
      .toEqual([mount, unmount, mount, "Session saved"]);
    expect(notifications(owned)).toEqual([unmount]);
  });

  test("the timeline owner receives delivery decisions alongside copied notices", async () => {
    const omp = new FakeOmp();
    const client = new OmpAgentClient({ logger: createTestLogger(), runtime: omp });
    const session = await client.createSession({ provider: "omp", cwd: process.cwd() });
    cleanups.push(() => session.close());
    const observer: AgentStreamEvent[] = [];
    session.subscribe((event) => observer.push(event));
    const recorded: AgentTimelineItem[] = [];
    const history = new TimelineDeliveryHistory();
    const release = session.subscribe(
      (event, delivery) => {
        if (event.type !== "timeline") return;
        const item = { ...event.item };
        const record = delivery?.(history);
        if (record === null) return;
        recorded.push(item);
        record?.(recorded.length);
      },
      { timelineOwner: true },
    );
    const anotherOwner = () => session.subscribe(() => {}, { timelineOwner: true });
    expect(anotherOwner).toThrow(/timeline owner/);
    omp.latestSession().emit(notice(BROWSER_AND_LINEAR));
    omp.latestSession().emit(notice(BROWSER_AND_LINEAR));
    await waitForImmediate();
    expect(notifications(recorded)).toEqual([BROWSER_AND_LINEAR]);
    expect(observer.filter((event) => event.type === "timeline")).toHaveLength(2);
    release();
    expect(anotherOwner).not.toThrow();
  });

  test("an approval mode change keeps the mount set the timeline already shows", async () => {
    const omp = new FakeOmp();
    const client = new OmpAgentClient({ logger: createTestLogger(), runtime: omp });
    const session = await client.createSession({ provider: "omp", cwd: process.cwd() });
    cleanups.push(() => session.close());
    const items: AgentTimelineItem[] = [];
    session.subscribe((event) => {
      if (event.type === "timeline") items.push(event.item);
    });
    omp.latestSession().emit(notice(BROWSER_AND_LINEAR));
    await waitForImmediate();

    await session.setMode("ask");
    omp.latestSession().emit(notice(BROWSER_AND_LINEAR));
    await waitForImmediate();

    expect(omp.recordedLaunches).toHaveLength(2);
    expect(notifications(items)).toEqual([BROWSER_AND_LINEAR]);
  });
});

/** A daemon AgentManager driving one OMP agent through FakeOmp. */
class DaemonTimelineHarness {
  readonly omp = new FakeOmp();
  readonly timeline = new AgentTimeline();
  readonly manager = new AgentManager({
    timeline: this.timeline,
    clients: {
      omp: new OmpAgentClient({
        logger: createTestLogger(),
        runtime: this.omp,
        // FakeOmp supplies the runtime; the manager still checks command availability.
        runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
      }),
    },
    logger: createTestLogger(),
  });
  readonly live: Array<{
    epoch: string | undefined;
    seq: number | undefined;
    item: AgentTimelineItem;
  }> = [];

  constructor(readonly agentId: string) {
    cleanups.push(() => closeQuietly(this.manager, agentId));
    this.manager.subscribe(
      (event: AgentManagerEvent) => {
        if (event.type === "agent_stream" && event.event.type === "timeline") {
          this.live.push({ epoch: event.epoch, seq: event.seq, item: event.event.item });
        }
      },
      { agentId, replayState: false },
    );
  }

  /** What the agent loader does when a chat opens an agent the daemon has not loaded. */
  async load(handle: AgentPersistenceHandle): Promise<void> {
    await this.manager.resumeAgentFromPersistence(handle, undefined, this.agentId);
  }

  async announce(event: OmpRuntimeEvent | string): Promise<void> {
    this.omp.latestSession().emit(typeof event === "string" ? notice(event) : event);
    await waitForImmediate();
  }

  async prompt(text: string): Promise<void> {
    await this.manager.appendTimelineItem(this.agentId, { type: "user_message", text });
  }

  fetchAll() {
    return this.manager.fetchTimeline(this.agentId, { direction: "tail", limit: 0 });
  }

  async fetchedNotifications(): Promise<string[]> {
    return notifications((await this.fetchAll()).rows.map((row) => row.item));
  }
}

describe("OMP mount notices in the daemon timeline", () => {
  test("live delivery and fetched history agree after idle collection relaunches OMP", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    await daemon.load(persistenceHandle(await writeSessionFile()));
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.prompt("first prompt");
    const handle = daemon.manager.getAgent(AGENT_ID)?.persistence;
    if (!handle) throw new Error("OMP agent has no persistence handle");
    const epoch = (await daemon.fetchAll()).epoch;
    const historyRows = (await daemon.fetchAll()).rows.length - 2;

    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.announce(notice("Session saved", { source: null }));
    await daemon.prompt("second prompt");
    await daemon.manager.flush();

    const fetched = await daemon.fetchAll();
    expect(daemon.omp.recordedLaunches.at(-1)?.session).toBe(handle.nativeHandle);
    expect(fetched.epoch).toBe(epoch);
    expect(fetched.rows.slice(historyRows).map((row) => row.item)).toEqual([
      { type: "notification", level: "info", message: BROWSER_AND_LINEAR },
      expect.objectContaining({ type: "user_message", text: "first prompt" }),
      { type: "notification", level: "info", message: "Session saved" },
      expect.objectContaining({ type: "user_message", text: "second prompt" }),
    ]);
    const liveRows = daemon.live.filter((entry) => entry.epoch === epoch);
    expect(liveRows.map((entry) => entry.item)).toEqual(
      fetched.rows.slice(historyRows).map((row) => row.item),
    );
    expect(liveRows.map((entry) => entry.seq)).toEqual(
      fetched.rows.slice(historyRows).map((row) => row.seqEnd),
    );
    const seqs = fetched.rows.map((row) => row.seqEnd);
    expect(seqs).toEqual(seqs.map((_seq, index) => index + 1));
    expect(fetched.hasOlder).toBe(false);
    expect(fetched.hasNewer).toBe(false);

    const afterFirstPrompt = await daemon.manager.fetchTimeline(AGENT_ID, {
      direction: "after",
      cursor: { epoch, seq: historyRows + 2 },
      limit: 0,
    });
    expect(afterFirstPrompt.gap).toBe(false);
    expect(afterFirstPrompt.rows.map((row) => row.item)).toEqual(
      fetched.rows.slice(historyRows + 2).map((row) => row.item),
    );
  });

  test("a mount notice before history reconciliation suppresses the next relaunch", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.manager.resumeAgentFromPersistence(handle, undefined, AGENT_ID);
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.manager.reconcileProviderHistory(AGENT_ID);

    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);

    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("an accepted prompt keeps the mount staged before its start", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    const stream = daemon.manager.streamAgent(AGENT_ID, "pending");
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([]);
    await stream.next();
    await daemon.manager.flush();
    await stream.return(undefined);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("closing before a pending prompt starts does not hide a staged mount", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    const stream = daemon.manager.streamAgent(AGENT_ID, "pending");
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([]);
    await daemon.manager.closeAgent(AGENT_ID);
    await stream.return(undefined);
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("staged mount changes are compared in delivery order", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    await daemon.load(persistenceHandle(await writeSessionFile()));
    await daemon.announce(BROWSER_AND_LINEAR);
    const stream = daemon.manager.streamAgent(AGENT_ID, "pending");
    const unmount = "xd://: unmounted browser";
    await daemon.announce(unmount);
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.announce(BROWSER_AND_LINEAR);
    await stream.next();
    await daemon.manager.flush();
    await stream.return(undefined);
    expect(await daemon.fetchedNotifications()).toEqual([
      BROWSER_AND_LINEAR,
      unmount,
      BROWSER_AND_LINEAR,
    ]);
  });

  test("a rewind committed while closed retires remembered mounts", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    const scope = { agentId: AGENT_ID };
    const intent = await daemon.timeline.beginRewind(scope, "u1");
    await daemon.timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.timeline.completeRewind(scope, intent.id);
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("deleting history releases mount state for the same agent id", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.timeline.delete({ agentId: AGENT_ID });
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("rewind does not turn an ordinary notification into a mount", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    await daemon.announce(notice(BROWSER_AND_LINEAR, { source: "btw-history" }));
    await daemon.manager.appendTimelineItem(AGENT_ID, {
      type: "user_message",
      text: "later prompt",
      messageId: "u2",
    });
    await daemon.manager.rewind(AGENT_ID, "u2", "conversation");
    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.load(handle);
    const before = daemon.live.length;
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(notifications(daemon.live.slice(before).map((row) => row.item))).toEqual([
      BROWSER_AND_LINEAR,
    ]);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR, BROWSER_AND_LINEAR]);
  });

  test("rewinding a later prompt keeps the mount state before the cut", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.manager.appendTimelineItem(AGENT_ID, {
      type: "user_message",
      text: "later prompt",
      messageId: "u2",
    });
    await daemon.announce("xd://: unmounted browser");
    await daemon.manager.rewind(AGENT_ID, "u2", "conversation");
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);

    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.load(handle);
    const before = daemon.live.length;
    await daemon.announce(BROWSER_AND_LINEAR);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
    expect(notifications(daemon.live.slice(before).map((row) => row.item))).toEqual([]);
  });

  test("a notice discarded during rewind does not hide the next announcement", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    const handle = persistenceHandle(await writeSessionFile());
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);
    const userMessage = (await daemon.fetchAll()).rows
      .map((row) => row.item)
      .find((item) => item.type === "user_message");
    if (userMessage?.type !== "user_message" || !userMessage.messageId) {
      throw new Error("History has no user message to rewind to");
    }

    const runtime = daemon.omp.latestSession();
    const start = runtime.getStateRequestCount;
    const releaseBranch = runtime.holdStateRequests();
    const rewind = daemon.manager.rewind(AGENT_ID, userMessage.messageId, "conversation");
    await runtime.waitForStateRequests(start + 1);
    releaseBranch();
    const releaseRefresh = runtime.holdStateRequests();
    await runtime.waitForStateRequests(start + 2);
    await daemon.announce(BROWSER_AND_LINEAR);
    releaseRefresh();
    await rewind;
    expect(await daemon.fetchedNotifications()).toEqual([]);
    await daemon.manager.closeAgent(AGENT_ID);
    await daemon.load(handle);
    await daemon.announce(BROWSER_AND_LINEAR);

    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });

  test("reloading from disk retains the original mount notice", async () => {
    const daemon = new DaemonTimelineHarness(AGENT_ID);
    await daemon.load(persistenceHandle(await writeSessionFile()));
    await daemon.announce(BROWSER_AND_LINEAR);
    const epoch = (await daemon.fetchAll()).epoch;

    await daemon.manager.reloadAgentSession(AGENT_ID, undefined, { rehydrateFromDisk: true });
    await daemon.manager.reconcileProviderHistory(AGENT_ID);
    await daemon.announce(BROWSER_AND_LINEAR);
    await daemon.manager.reloadAgentSession(AGENT_ID);
    await daemon.announce(BROWSER_AND_LINEAR);

    expect((await daemon.fetchAll()).epoch).toBe(epoch);
    expect(await daemon.fetchedNotifications()).toEqual([BROWSER_AND_LINEAR]);
  });
});
