import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  countedBackgroundWork,
  deriveAgentStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import { createChangeRequestWatches } from "./index.js";
import { AgentBackgroundWorkStore } from "../background-work/index.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  parseAgentMessages,
} from "../agent-messages/index.js";
import { fingerprintRequest } from "../../message-receipts/index.js";
import { createTestMessageReceipts } from "../../test-utils/receipt-stores.js";
import { createGitHubService } from "../../../services/github-service.js";
import type { ChangeRequestRouter } from "../../../services/change-request-router.js";
import type {
  ChangeRequestSnapshot,
  ChangeRequestSource,
} from "../../../services/change-request-source.js";

const url = "https://github.com/owner/repo/pull/42";
const gitlabUrl = "https://gitlab.com/org/sub/app/-/merge_requests/9";
const reviewUrl = url + "#pullrequestreview-1";
const initial: ChangeRequestSnapshot = {
  state: "open",
  headSha: "aaa",
  checksState: "pending",
  checks: [],
  reviewDecision: null,
  activity: [],
};

afterEach(() => vi.useRealTimers());

async function createTestHome() {
  const artifacts = join(import.meta.dirname, "../../../../../../.artifacts");
  await mkdir(artifacts, { recursive: true });
  return mkdtemp(join(artifacts, "pr-watches-"));
}

function createHarness(
  home: string,
  {
    isActive = async (_id: string) => true,
    observationFails = false,
    resolveFails = false,
    extraSources = {} as Record<string, ChangeRequestSource>,
    messageStore = createMemoryAgentMessageQueueStore(),
  } = {},
) {
  const observations = new Map<string, Parameters<ChangeRequestSource["observe"]>[1]>();
  const backgroundWork = new AgentBackgroundWorkStore();
  const busy = new Set<string>();
  const turns: { recipientId: string; prompt: string }[] = [];
  const listeners = new Set<(id: string) => void>();
  const resolveCalls: string[] = [];
  const receipts = createTestMessageReceipts(home);
  const messages = createAgentMessageDelivery({
    store: messageStore,
    onDelivered: async ({ recipientId, id, fingerprint }) => {
      if (fingerprint) {
        await receipts.complete({ agentId: recipientId, messageId: id, fingerprint });
      }
    },
    isRunning: (id) => busy.has(id),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async dispatch(request) {
      turns.push({ recipientId: request.recipientId, prompt: String(request.prompt) });
      return { disposition: "turn_started", started: Promise.resolve() };
    },
    onError(error) {
      throw error;
    },
  });
  function createFakeSource(
    describe: (address: string) => string,
    accepts: (input: string) => boolean,
  ): ChangeRequestSource {
    return {
      resolve: (input) => {
        if (!accepts(input)) throw new Error("Unsupported URL for fake forge");
        return input.replace(/\/+$/, "");
      },
      describe,
      observe(address, callbacks) {
        observations.set(address, callbacks);
        queueMicrotask(() => {
          if (observationFails) callbacks.error(new Error("Forge unavailable"));
          else void callbacks.snapshot(initial);
        });
        return () => observations.delete(address);
      },
    };
  }
  const sources: Record<string, ChangeRequestSource> = {
    github: createFakeSource(
      () => "owner/repo #42",
      (input) => input.includes("/pull/"),
    ),
    gitlab: createFakeSource(
      () => "org/sub/app !9",
      (input) => input.includes("/merge_requests/"),
    ),
    ...extraSources,
  };
  const router: ChangeRequestRouter = {
    async resolve(input) {
      resolveCalls.push(input);
      if (resolveFails) throw new Error("Host probe failed");
      const forge = input.includes("gitlab") ? "gitlab" : "github";
      const source = sources[forge];
      if (!source) throw new Error(`Unsupported forge: ${forge}`);
      return { forge, url: source.resolve(input) };
    },
    source(forge) {
      return sources[forge] ?? null;
    },
  };
  const watches = createChangeRequestWatches({
    router,
    paseoHome: home,
    logger: pino({ enabled: false }),
    isActive,
    messages: () => messages,
    receipts: () => receipts,
    backgroundWork,
  });
  return {
    observations,
    turns,
    busy,
    messages,
    watches,
    backgroundWork,
    resolveCalls,
    idle(id: string) {
      busy.delete(id);
      for (const listener of listeners) listener(id);
    },
    async close() {
      await watches.close();
      await messages.close();
    },
  };
}

test("subscribes to a GitHub Enterprise pull request without API rate limiting", async () => {
  const home = await createTestHome();
  const enterpriseUrl = "https://ghe.example.com/owner/repo/pull/42";
  const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  const github = createGitHubService({
    resolveGhPath: async () => "gh",
    async runner(args, options) {
      if (args.at(-1) === "user") return { stdout: "", stderr: "" };
      expect(options.envOverlay?.GH_HOST).toBe("ghe.example.com");
      expect(args.at(-1)).toContain("pullRequest(number: 42)");
      return {
        stderr: "",
        stdout: JSON.stringify({
          data: {
            rateLimit: null,
            request0: {
              pullRequest: {
                state: "OPEN",
                headRefOid: "abc",
                reviewDecision: null,
                statusCheckRollup: null,
                comments: empty,
                reviews: empty,
                reviewThreads: empty,
                timelineItems: { nodes: [] },
              },
            },
          },
        }),
      };
    },
  });
  const h = createHarness(home, { extraSources: { github: github.changeRequests } });
  try {
    await h.watches.start();
    await expect(h.watches.subscribe("first", enterpriseUrl)).resolves.toMatchObject({
      url: enterpriseUrl,
      state: "open",
      headSha: "abc",
      subscribed: true,
      stale: false,
    });
  } finally {
    await h.close();
    github.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

test("lists and stops each agent's subscription through the background work registry", async () => {
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.watches.subscribe("second", url);
    const [first] = h.backgroundWork.list("first");
    const [second] = h.backgroundWork.list("second");
    expect(first).toMatchObject({
      description: "owner/repo #42",
      changeRequestUrl: url,
      kind: "monitor",
      canStop: true,
    });
    expect(second).toMatchObject({ id: first.id, description: first.description });
    expect(h.backgroundWork.summary("first")).toEqual({ count: 1 });
    expect(h.backgroundWork.summary("second")).toEqual({ count: 1 });
    expect(countedBackgroundWork(h.backgroundWork.summary("first"))).toBe(1);
    expect(
      deriveAgentStateBucket({
        status: "idle",
        backgroundWork: h.backgroundWork.summary("first"),
      }),
    ).toBe("waiting");

    await h.watches.subscribe("first", url);
    await h.observations.get(url)!.snapshot(initial);
    expect(h.backgroundWork.list("first")).toEqual([first]);
    expect(h.observations.size).toBe(1);

    // Stop passes registry authorization before the watch mutation lane catches up.
    const unsubscribe = h.watches.unsubscribe("first", url);
    const resubscribe = h.watches.subscribe("first", url);
    const staleStop = h.backgroundWork.stopDaemon("first", first.id, first.stopToken!);
    await expect(staleStop).rejects.toThrow("Background work is no longer available to stop");
    await expect(unsubscribe).resolves.toMatchObject({ removed: true });
    await expect(resubscribe).resolves.toMatchObject({ subscribed: true });
    const [replacement] = h.backgroundWork.list("first");
    expect(replacement.stopToken).not.toBe(first.stopToken);
    await h.backgroundWork.stopDaemon("first", replacement.id, replacement.stopToken!);
    expect(h.backgroundWork.summary("first")).toBeUndefined();
    expect(
      deriveAgentStateBucket({
        status: "idle",
        backgroundWork: h.backgroundWork.summary("first"),
      }),
    ).toBe("done");
    expect(h.backgroundWork.list("second")).toEqual([second]);
    expect(h.observations.size).toBe(1);
    await h.watches.unsubscribe("second", url);
    expect(h.backgroundWork.summary("second")).toBeUndefined();
    expect(h.observations.size).toBe(0);
    await h.watches.subscribe("first", url);
    await h.watches.archive("first");
    expect(h.backgroundWork.list("first")).toEqual([]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "shares the next turn with a child report when unsubscribe is %s",
  async (unsubscribe) => {
    vi.useFakeTimers();
    const home = await createTestHome();
    const h = createHarness(home);
    try {
      await h.watches.start();
      await h.watches.subscribe("parent", url);
      h.busy.add("parent");
      const report = await h.messages.enqueue({
        recipientId: "parent",
        source: { kind: "agent-message", agentId: "child" },
        text: "Child report",
      });
      await h.observations.get(url)!.snapshot({
        ...initial,
        activity: [{ id: "review", kind: "review", url: reviewUrl }],
      });
      await vi.advanceTimersByTimeAsync(32_000);
      expect(h.turns).toEqual([]);
      const dispatches = h.messages.waitForDispatch("parent", new AbortController().signal);
      if (unsubscribe)
        await expect(h.watches.unsubscribe("parent", url)).resolves.toMatchObject({
          removed: true,
        });
      h.idle("parent");
      await report.dispatched;
      await dispatches;
      expect(h.turns).toHaveLength(1);
      const delivered = parseAgentMessages(h.turns[0]!.prompt);
      expect(delivered).toEqual([
        expect.objectContaining({
          source: { kind: "agent-message", agentId: "child" },
          text: "Child report",
        }),
        ...(!unsubscribe
          ? [
              expect.objectContaining({
                source: { kind: "change-request-update", url },
                text: expect.stringContaining(reviewUrl),
              }),
            ]
          : []),
      ]);
    } finally {
      await h.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("shares one observation and preserves a fixed digest window for a later subscriber", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.watches.subscribe("first", url);
    const observer = h.observations.get(url)!;
    const checkUrl = "https://github.com/owner/repo/actions/runs/1";
    const failing = {
      ...initial,
      checksState: "failed" as const,
      checks: [{ id: "1", name: "build", state: "failed" as const, url: checkUrl }],
    };
    await observer.snapshot(failing);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(h.watches.subscribe("second", url)).resolves.toMatchObject({
      checks: failing.checks,
    });
    expect(h.observations.get(url)).toBe(observer);
    await observer.snapshot({
      ...failing,
      activity: [{ id: "101", kind: "comment", url: url + "#issuecomment-101" }],
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(h.messages.hasPending("first")).toBe(false);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(h.turns).toHaveLength(2);
    expect(h.turns.find(({ recipientId }) => recipientId === "first")?.prompt).toContain(checkUrl);
    expect(h.turns.find(({ recipientId }) => recipientId === "second")?.prompt).not.toContain(
      checkUrl,
    );
    expect(h.turns.every(({ prompt }) => prompt.includes("#issuecomment-101"))).toBe(true);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("can withdraw a terminal digest after its observation has stopped", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.watches.subscribe("second", url);
    h.busy.add("first");
    await h.observations.get(url)!.snapshot({ ...initial, state: "merged" });
    expect(h.observations.has(url)).toBe(false);
    expect(h.backgroundWork.list("first")).toEqual([]);
    expect(h.backgroundWork.list("second")).toEqual([]);
    await vi.advanceTimersByTimeAsync(32_000);
    await expect(h.watches.unsubscribe("first", url)).resolves.toMatchObject({ removed: true });
    h.idle("first");
    expect(h.turns).toEqual([
      { recipientId: "second", prompt: expect.stringContaining("Change request merged.") },
    ]);
    await expect(h.watches.unsubscribe("second", url)).resolves.toMatchObject({ removed: false });
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test.each([0, 32_000])(
  "withdraws a terminal update without a host probe after %i ms",
  async (elapsed) => {
    vi.useFakeTimers();
    const home = await createTestHome();
    const enterpriseUrl = "https://github.example.com/owner/repo/pull/42";
    const { activity: _activity, ...snapshot } = initial;
    await writeFile(
      join(home, "change-request-watches.json"),
      JSON.stringify([
        {
          forge: "github",
          url: enterpriseUrl,
          snapshot,
          seenActivity: [],
          watchers: [{ agentId: "first" }],
        },
      ]),
    );
    const h = createHarness(home, { resolveFails: true });
    try {
      h.busy.add("first");
      await h.watches.start();
      await h.observations.get(enterpriseUrl)!.snapshot({ ...initial, state: "merged" });
      expect(h.observations.has(enterpriseUrl)).toBe(false);
      await vi.advanceTimersByTimeAsync(elapsed);
      await expect(h.watches.unsubscribe("first", `${enterpriseUrl}/`)).resolves.toEqual({
        url: enterpriseUrl,
        removed: true,
      });
      expect(h.resolveCalls).toEqual([]);
      h.idle("first");
      await vi.advanceTimersByTimeAsync(32_000);
      expect(h.turns).toEqual([]);
    } finally {
      await h.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("retains the current observation as the last subscriber leaves and a new one joins", async () => {
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("first", url);
    const observer = h.observations.get(url)!;
    await observer.snapshot({ ...initial, headSha: "new-head" });
    const [, joined] = await Promise.all([
      h.watches.unsubscribe("first", url),
      h.watches.subscribe("second", url),
    ]);
    expect(joined).toMatchObject({ subscribed: true, headSha: "new-head" });
    expect(h.observations.get(url)).toBe(observer);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("flushes buffered digests on graceful close, keeps durable baseline, and avoids duplicates on restart", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("first", url);
    const [beforeRestart] = h.backgroundWork.list("first");
    h.busy.add("first");
    await h.observations
      .get(url)!
      .snapshot({ ...initial, headSha: "new-head", checksState: "passed" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(h.messages.hasPending("first")).toBe(false);
    await h.close();
    expect(h.turns).toEqual([]);
    expect((await messageStore.listByRecipient("first")).map((item) => item.text)).toEqual([
      expect.stringContaining("Checks passed on new-head."),
    ]);

    h = createHarness(home, { observationFails: true, messageStore });
    await h.messages.start();
    await h.watches.start();
    expect(h.backgroundWork.list("first")).toEqual([
      { ...beforeRestart, stopToken: expect.any(String) },
    ]);
    const result = await Promise.race([
      h.watches.subscribe("first", url),
      Promise.resolve().then(async () => {
        await vi.advanceTimersByTimeAsync(100);
        return "subscribe still pending";
      }),
    ]);
    expect(result).toMatchObject({ headSha: "new-head", subscribed: true, stale: true });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([
      { recipientId: "first", prompt: expect.stringContaining("Checks passed on new-head.") },
    ]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("flushes terminal merge/close digests on graceful close without losing or duplicating them on restart", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.watches.subscribe("second", url);
    await h.observations.get(url)!.snapshot({ ...initial, state: "merged" });
    expect(h.observations.has(url)).toBe(false);
    expect(h.messages.hasPending("first")).toBe(false);
    expect(h.messages.hasPending("second")).toBe(false);

    await h.watches.close();
    expect(h.messages.hasPending("first")).toBe(true);
    expect(h.messages.hasPending("second")).toBe(true);
    await h.messages.close();
    expect(h.turns).toEqual([]);
    expect(JSON.parse(await readFile(join(home, "change-request-watches.json"), "utf8"))).toEqual(
      [],
    );

    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toHaveLength(2);
    expect(h.turns).toEqual(
      expect.arrayContaining([
        { recipientId: "first", prompt: expect.stringContaining("Change request merged.") },
        { recipientId: "second", prompt: expect.stringContaining("Change request merged.") },
      ]),
    );
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("recovers buffered open and terminal digests after a crash mid-window without duplicating on later restarts", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  const checkUrl = "https://github.com/owner/repo/actions/runs/99";
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.watches.subscribe("second", gitlabUrl);
    await h.observations.get(url)!.snapshot({
      ...initial,
      checksState: "failed",
      checks: [{ id: "99", name: "ci", state: "failed", url: checkUrl }],
      activity: [{ id: "review-1", kind: "review", url: reviewUrl }],
    });
    await h.observations.get(gitlabUrl)!.snapshot({ ...initial, state: "merged" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.messages.hasPending("first")).toBe(false);
    expect(h.messages.hasPending("second")).toBe(false);

    // Simulate crash/OOM: abandon the old instance without calling close().
    vi.clearAllTimers();

    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.turns).toHaveLength(2);
    expect(h.turns.find(({ recipientId }) => recipientId === "first")?.prompt).toContain(checkUrl);
    expect(h.turns.find(({ recipientId }) => recipientId === "first")?.prompt).toContain(reviewUrl);
    expect(h.turns.find(({ recipientId }) => recipientId === "second")?.prompt).toContain(
      "Change request merged.",
    );

    const saved = JSON.parse(
      await readFile(join(home, "change-request-watches.json"), "utf8"),
    ) as Array<{ url: string; pendingDigest?: unknown }>;
    expect(saved).toEqual([expect.objectContaining({ url })]);
    expect(saved[0]?.pendingDigest).toBeUndefined();

    // A subsequent restart does not duplicate the already-delivered digests.
    await h.close();
    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("deduplicates a recovered digest when a crash happened after enqueue and before clearing disk", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  const { activity: _activity, ...snapshot } = initial;
  const digestText = [`Paseo change request update for ${url}`, "Checks passed on aaa."].join("\n");
  await messageStore.enqueue({
    recipientId: "first",
    id: "change-request-digest:digest-1:first",
    fingerprint: fingerprintRequest({
      kind: "change-request-update",
      url,
      text: digestText,
    }),
    enqueuedAt: new Date().toISOString(),
    text: digestText,
    attachments: [],
    source: { kind: "change-request-update", url },
    unarchive: false,
    clearPendingPermissions: false,
    urgency: null,
    held: false,
  });
  await writeFile(
    join(home, "change-request-watches.json"),
    JSON.stringify([
      {
        forge: "github",
        url,
        snapshot: { ...snapshot, checksState: "passed" },
        seenActivity: [],
        watchers: [{ agentId: "first" }],
        pendingDigest: {
          id: "digest-1",
          recipients: [{ agentId: "first", events: ["Checks passed on aaa."] }],
        },
      },
    ]),
  );

  const h = createHarness(home, { messageStore });
  try {
    h.busy.add("first");
    await h.messages.start();
    await h.watches.start();
    h.idle("first");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.turns).toEqual([
      { recipientId: "first", prompt: expect.stringContaining("Checks passed on aaa.") },
    ]);
    const saved = JSON.parse(
      await readFile(join(home, "change-request-watches.json"), "utf8"),
    ) as Array<{ pendingDigest?: unknown }>;
    expect(saved[0]?.pendingDigest).toBeUndefined();
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("does not repeat a digest after restart when dispatch completed before clearing pendingDigest on disk", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.observations.get(url)!.snapshot({ ...initial, checksState: "passed" });
    // Capture the watch file while pendingDigest is still on disk (before handoff clears it).
    const beforeHandoff = await readFile(join(home, "change-request-watches.json"), "utf8");
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([
      { recipientId: "first", prompt: expect.stringContaining("Checks passed on aaa.") },
    ]);
    await h.close();
    // Simulate a crash or failed atomic rewrite that left the pre-handoff file on disk.
    await writeFile(join(home, "change-request-watches.json"), beforeHandoff, "utf8");

    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);
    const saved = JSON.parse(
      await readFile(join(home, "change-request-watches.json"), "utf8"),
    ) as Array<{ pendingDigest?: unknown }>;
    expect(saved[0]?.pendingDigest).toBeUndefined();
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("does not restore a withdrawn close update after restart when the handoff rewrite failed", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const file = join(home, "change-request-watches.json");
  const backup = join(home, "stale-watches.json");
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("first", url);
    h.busy.add("first");
    await h.observations.get(url)!.snapshot({ ...initial, state: "closed" });

    // Force the handoff rewrite to fail while enqueue succeeds into the queue.
    // Switch to real timers once the 30s digest fires so Windows' bounded EPERM retry in
    // writeJsonFileAtomic settles instead of stalling under frozen fake timers.
    await rename(file, backup);
    await mkdir(file);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await vi.waitFor(async () => {
      expect(await messageStore.listByRecipient("first")).toHaveLength(1);
    });
    // While the watch file is still unwritable, unsubscribe refuses to report removal
    // rather than dropping only the queue copy while a stale digest stays on disk.
    await expect(h.watches.unsubscribe("first", url)).rejects.toThrow();
    expect(await messageStore.listByRecipient("first")).toHaveLength(1);

    // Restore the stale pre-handoff file on disk (as left by a failed atomic write).
    await rm(file, { recursive: true, force: true });
    await rename(backup, file);

    await expect(h.watches.unsubscribe("first", url)).resolves.toEqual({ url, removed: true });
    expect(await messageStore.listByRecipient("first")).toEqual([]);
    await h.close();

    vi.useFakeTimers();
    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
  } finally {
    vi.useRealTimers();
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("does not restore a close update withdrawn after startup when the startup rewrite failed", async () => {
  const home = await createTestHome();
  const file = join(home, "change-request-watches.json");
  const backup = join(home, "stale-watches.json");
  const messageStore = createMemoryAgentMessageQueueStore();
  const { activity: _activity, ...snapshot } = initial;
  await writeFile(
    file,
    JSON.stringify([
      {
        forge: "github",
        url,
        snapshot: { ...snapshot, state: "closed" },
        seenActivity: [],
        watchers: [],
        pendingDigest: {
          id: "startup-close-1",
          recipients: [{ agentId: "first", events: ["Change request closed."] }],
        },
      },
    ]),
    "utf8",
  );

  let h = createHarness(home, {
    messageStore,
    async isActive() {
      // Block the watch file before start() tries to clear the recovered pendingDigest.
      await rename(file, backup);
      await mkdir(file);
      return true;
    },
  });
  try {
    h.busy.add("first");
    await h.messages.start();
    await h.watches.start();
    expect(await messageStore.listByRecipient("first")).toHaveLength(1);

    // While the watch file is still unwritable, unsubscribe rejects rather than clearing only the queue.
    await expect(h.watches.unsubscribe("first", url)).rejects.toThrow();
    expect(await messageStore.listByRecipient("first")).toHaveLength(1);

    // Restore the stale file on disk so unsubscribe can durably clear both copies.
    await rm(file, { recursive: true, force: true });
    await rename(backup, file);
    await expect(h.watches.unsubscribe("first", url)).resolves.toEqual({ url, removed: true });
    expect(await messageStore.listByRecipient("first")).toEqual([]);
    await h.close();

    vi.useFakeTimers();
    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
  } finally {
    vi.useRealTimers();
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("preserves a prior subscriber's close update when the PR reopens and a later subscriber unsubscribes before flush", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("agent-a", url);
    await h.observations.get(url)!.snapshot({ ...initial, state: "closed" });
    expect(h.observations.has(url)).toBe(false);

    // Within the same 30s window, the PR reopens, agent B subscribes, a check passes, and B unsubscribes.
    await h.watches.subscribe("agent-b", url);
    await h.observations.get(url)!.snapshot({ ...initial, checksState: "passed" });
    await h.watches.unsubscribe("agent-b", url);

    // Simulate crash/restart before the 30s window flushes.
    vi.clearAllTimers();

    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.turns).toEqual([
      { recipientId: "agent-a", prompt: expect.stringContaining("Change request closed.") },
    ]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("does not deliver withdrawn or archived pending digests after a crash", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("withdrawn", url);
    await h.watches.subscribe("archived-offline", url);
    await h.watches.subscribe("active", url);
    await h.observations.get(url)!.snapshot({ ...initial, state: "merged" });
    await h.watches.unsubscribe("withdrawn", url);

    // Crash before the 30s window fires.
    vi.clearAllTimers();

    h = createHarness(home, {
      messageStore,
      isActive: async (id) => id !== "archived-offline",
    });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.turns).toEqual([
      { recipientId: "active", prompt: expect.stringContaining("Change request merged.") },
    ]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("retains pending digests on disk if message enqueue fails during close and delivers on restart", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const messageStore = createMemoryAgentMessageQueueStore();
  let h = createHarness(home, { messageStore });
  try {
    await h.messages.start();
    await h.watches.start();
    await h.watches.subscribe("first", url);
    await h.observations.get(url)!.snapshot({ ...initial, checksState: "passed" });
    // Close messages first so watches.close() cannot enqueue into it.
    await h.messages.close();
    await h.watches.close();
    expect(await messageStore.listByRecipient("first")).toEqual([]);

    h = createHarness(home, { messageStore });
    await h.messages.start();
    await h.watches.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.turns).toEqual([
      { recipientId: "first", prompt: expect.stringContaining("Checks passed on aaa.") },
    ]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("retries a failed pending digest for an unsupported forge once the message queue accepts it", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const file = join(home, "change-request-watches.json");
  const messageStore = createMemoryAgentMessageQueueStore();
  const unknownUrl = "https://future.example.com/team/repo/cr/5";
  const { activity: _activity, ...snapshot } = initial;
  await writeFile(
    file,
    JSON.stringify([
      {
        forge: "futureforge",
        url: unknownUrl,
        snapshot,
        seenActivity: [],
        watchers: [{ agentId: "future-agent" }],
        pendingDigest: {
          id: "future-digest-1",
          recipients: [{ agentId: "future-agent", events: ["Checks passed on aaa."] }],
        },
      },
    ]),
    "utf8",
  );

  let failFirst = true;
  const h = createHarness(home, { messageStore });
  const originalEnqueue = h.messages.enqueue.bind(h.messages);
  h.messages.enqueue = (message) => {
    if (failFirst) {
      failFirst = false;
      return Promise.reject(new Error("Transient queue full"));
    }
    return originalEnqueue(message);
  };
  try {
    await h.messages.start();
    await h.watches.start();
    expect(h.turns).toEqual([]);

    // Retry fires after the 30s window and delivers while keeping the unknown forge watch intact.
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(h.messages.hasPending("future-agent")).toBe(true));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.turns).toEqual([
      { recipientId: "future-agent", prompt: expect.stringContaining("Checks passed on aaa.") },
    ]);
    await vi.waitFor(async () => {
      const saved = JSON.parse(await readFile(file, "utf8")) as Array<{
        forge?: string;
        url: string;
        pendingDigest?: unknown;
      }>;
      expect(saved).toEqual([expect.objectContaining({ forge: "futureforge", url: unknownUrl })]);
      expect(saved[0]?.pendingDigest).toBeUndefined();
    });
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("wakes the owner once for an edited summary and preserves revisions across restart", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  let h = createHarness(home);
  const comment = {
    id: "summary",
    kind: "comment" as const,
    url: `${url}#issuecomment-1`,
    updatedAt: "2026-11-27T10:00:00Z",
  };
  try {
    await h.watches.start();
    await h.watches.subscribe("owner", url);
    await h.observations.get(url)!.snapshot({ ...initial, activity: [comment] });
    await vi.advanceTimersByTimeAsync(32_000);
    h.turns.length = 0;
    h.busy.add("owner");
    const edited = { ...comment, updatedAt: "2026-11-27T11:00:00Z" };
    await h.observations.get(url)!.snapshot({ ...initial, activity: [edited] });
    await h.observations.get(url)!.snapshot({ ...initial, activity: [edited] });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);
    h.idle("owner");
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0]).toMatchObject({ recipientId: "owner" });
    expect(h.turns[0]!.prompt).toContain(`Updated comment: ${comment.url}`);
    expect(h.turns[0]!.prompt.match(/Updated comment:/g)).toHaveLength(1);
    await h.close();

    h = createHarness(home);
    await h.watches.start();
    await h.observations.get(url)!.snapshot({ ...initial, activity: [edited] });
    await h.observations.get(url)!.snapshot({ ...initial, activity: [comment] });
    await h.observations.get(url)!.snapshot({ ...initial, activity: [edited] });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);
    await h.observations.get(url)!.snapshot({
      ...initial,
      activity: [{ ...edited, updatedAt: "2026-11-27T12:00:00Z" }],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0]!.prompt).toContain(`Updated comment: ${comment.url}`);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("reconciles legacy ID-only baselines once without replaying every old comment", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const { activity: _activity, ...snapshot } = initial;
  await writeFile(
    join(home, "change-request-watches.json"),
    JSON.stringify([
      {
        url,
        snapshot,
        seenActivity: ["first", "second"],
        watchers: [{ agentId: "owner" }],
      },
    ]),
  );
  const h = createHarness(home);
  const activity = ["first", "second"].map((id) => ({
    id,
    kind: "comment" as const,
    url: `${url}#issuecomment-${id}`,
    updatedAt: "2026-11-27T10:00:00Z",
  }));
  try {
    await h.watches.start();
    await h.observations.get(url)!.snapshot({ ...initial, activity });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0]!.prompt).toContain("recheck current status");
    expect(h.turns[0]!.prompt).not.toContain("#issuecomment-");
    await h.observations.get(url)!.snapshot({ ...initial, activity });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toHaveLength(1);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("recovers active watches even when pruning archived watchers cannot be written", async () => {
  const home = await createTestHome();
  const file = join(home, "change-request-watches.json");
  const backup = join(home, "saved-watches.json");
  let h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("archived", url);
    await h.watches.subscribe("active", url);
    await h.close();
    const stored = await readFile(file, "utf8");
    h = createHarness(home, {
      async isActive(id) {
        if (id !== "archived") return true;
        await rename(file, backup);
        await mkdir(file);
        return false;
      },
    });
    await h.watches.start();
    expect(h.backgroundWork.list("archived")).toEqual([]);
    expect(h.backgroundWork.summary("active")).toEqual({ count: 1 });
    await expect(h.watches.unsubscribe("archived", url)).resolves.toMatchObject({ removed: false });
    await expect(h.watches.subscribe("active", url)).resolves.toMatchObject({ subscribed: true });
    expect(await readFile(backup, "utf8")).toBe(stored);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("persists forge ids, restores legacy GitHub watches without probing, and preserves unknown forges", async () => {
  const home = await createTestHome();
  const file = join(home, "change-request-watches.json");
  const legacyRecord = {
    url,
    snapshot: {
      state: "open",
      headSha: "aaa",
      checksState: "pending",
      checks: [],
      reviewDecision: null,
    },
    seenActivity: [],
    watchers: [{ agentId: "legacy-agent", startedAt: "2026-01-01T00:00:00.000Z" }],
  };
  const unknownForgeRecord = {
    forge: "futureforge",
    url: "https://future.example.com/team/repo/cr/5",
    snapshot: legacyRecord.snapshot,
    seenActivity: [],
    watchers: [{ agentId: "future-agent", startedAt: "2026-01-01T00:00:00.000Z" }],
  };
  const strippedGitLabRecord = {
    url: gitlabUrl,
    snapshot: legacyRecord.snapshot,
    seenActivity: [],
    watchers: [{ agentId: "gitlab-agent", startedAt: "2026-01-01T00:00:00.000Z" }],
  };
  await writeFile(
    file,
    JSON.stringify([legacyRecord, strippedGitLabRecord, unknownForgeRecord]),
    "utf8",
  );

  const h = createHarness(home, { resolveFails: true });
  try {
    await h.watches.start();
    expect(h.resolveCalls).toEqual([]);
    expect(h.backgroundWork.list("legacy-agent")).toEqual([
      expect.objectContaining({ description: "owner/repo #42", kind: "monitor" }),
    ]);
    expect(h.backgroundWork.list("gitlab-agent")).toEqual([
      expect.objectContaining({ description: "org/sub/app !9", kind: "monitor" }),
    ]);
    expect(h.observations.has(url)).toBe(true);
    expect(h.observations.has(gitlabUrl)).toBe(true);

    // Unsubscribing an active watch succeeds even when host resolution is temporarily down.
    await expect(h.watches.unsubscribe("legacy-agent", `${url}/`)).resolves.toEqual({
      url,
      removed: true,
    });
    expect(h.backgroundWork.list("legacy-agent")).toEqual([]);
    const persisted = JSON.parse(await readFile(file, "utf8")) as Array<{
      forge?: string;
      url: string;
    }>;
    expect(persisted).toEqual([
      expect.objectContaining({ forge: "gitlab", url: gitlabUrl }),
      unknownForgeRecord,
    ]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("watches multiple forges concurrently with forge-native descriptions and custom approval messages", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const file = join(home, "change-request-watches.json");
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("agent-1", url);
    await h.watches.subscribe("agent-1", gitlabUrl);
    expect(h.backgroundWork.list("agent-1").map((item) => item.description)).toEqual([
      "owner/repo #42",
      "org/sub/app !9",
    ]);

    const persisted = JSON.parse(await readFile(file, "utf8")) as Array<{
      forge?: string;
      url: string;
    }>;
    expect(persisted.map(({ forge, url: entryUrl }) => ({ forge, url: entryUrl }))).toEqual([
      { forge: "github", url },
      { forge: "gitlab", url: gitlabUrl },
    ]);

    await h.observations.get(gitlabUrl)!.snapshot({
      ...initial,
      activity: [
        {
          id: "approval-note:77",
          kind: "approval",
          url: `${gitlabUrl}#note_77`,
          message: `Merge request approved by @alice (1/1 approvals): ${gitlabUrl}#note_77`,
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([
      {
        recipientId: "agent-1",
        prompt: expect.stringContaining(
          `Merge request approved by @alice (1/1 approvals): ${gitlabUrl}#note_77`,
        ),
      },
    ]);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("wakes once when remaining pending checks settle with prior failures and suppresses duplicates", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("agent-1", url);
    await h.watches.subscribe("agent-2", gitlabUrl);
    const githubObserver = h.observations.get(url)!;
    const gitlabObserver = h.observations.get(gitlabUrl)!;

    // GitHub-shaped partial failure: checksState is already "failed" while build is still pending.
    await githubObserver.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "failed" },
        { id: "2", name: "build", state: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0]!.prompt).toContain('Check failed on aaa: "lint"');

    // Remaining pending check passes -> 0 pending left, overall still failed -> settled wakeup.
    await githubObserver.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "failed" },
        { id: "2", name: "build", state: "passed" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(2));
    expect(h.turns[1]).toEqual({
      recipientId: "agent-1",
      prompt: expect.stringContaining("Checks settled with failures on aaa."),
    });
    expect(h.turns[1]!.prompt).not.toContain("Check failed");

    // Subsequent identical poll after settling emits zero duplicate wakeups.
    await githubObserver.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "failed" },
        { id: "2", name: "build", state: "passed" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toHaveLength(2);

    // GitLab-shaped partial failure: checksState stays "pending" while pipeline is running,
    // then transitions to "failed" once the remaining pending job passes alongside a new comment.
    await gitlabObserver.snapshot({
      ...initial,
      checksState: "pending",
      checks: [
        { id: "job:1", name: "unit", state: "failed" },
        { id: "job:2", name: "e2e", state: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(3));
    expect(h.turns[2]!.prompt).toContain('Check failed on aaa: "unit"');

    await gitlabObserver.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "job:1", name: "unit", state: "failed" },
        { id: "job:2", name: "e2e", state: "passed" },
      ],
      activity: [{ id: "comment:50", kind: "comment", url: `${gitlabUrl}#note_50` }],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(4));
    expect(h.turns[3]!.prompt).toContain("Checks settled with failures on aaa.");
    expect(h.turns[3]!.prompt).toContain(`${gitlabUrl}#note_50`);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("ignores mid-run passing checks while another check remains pending", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("agent-1", url);
    const observer = h.observations.get(url)!;

    await observer.snapshot({
      ...initial,
      checksState: "pending",
      checks: [
        { id: "1", name: "lint", state: "pending" },
        { id: "2", name: "unit", state: "pending" },
        { id: "3", name: "e2e", state: "pending" },
      ],
    });
    await observer.snapshot({
      ...initial,
      checksState: "pending",
      checks: [
        { id: "1", name: "lint", state: "passed" },
        { id: "2", name: "unit", state: "pending" },
        { id: "3", name: "e2e", state: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toEqual([]);

    // One check fails while two remain pending -> wakes on failure only.
    await observer.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "passed" },
        { id: "2", name: "unit", state: "failed" },
        { id: "3", name: "e2e", state: "pending" },
        { id: "4", name: "docs", state: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0]!.prompt).toContain('Check failed on aaa: "unit"');

    // One of the remaining checks passes while another is still pending -> zero wakeups.
    await observer.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "passed" },
        { id: "2", name: "unit", state: "failed" },
        { id: "3", name: "e2e", state: "passed" },
        { id: "4", name: "docs", state: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toHaveLength(1);

    // Final pending check passes -> wakes once with settled-with-failures.
    await observer.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "passed" },
        { id: "2", name: "unit", state: "failed" },
        { id: "3", name: "e2e", state: "passed" },
        { id: "4", name: "docs", state: "passed" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(2));
    expect(h.turns[1]!.prompt).toContain("Checks settled with failures on aaa.");
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("does not add a redundant settled-with-failures line when the last pending check itself fails", async () => {
  vi.useFakeTimers();
  const home = await createTestHome();
  const h = createHarness(home);
  try {
    await h.watches.start();
    await h.watches.subscribe("agent-1", url);
    const observer = h.observations.get(url)!;

    // Passing check + pending check -> last pending check fails.
    await observer.snapshot({
      ...initial,
      checksState: "pending",
      checks: [
        { id: "1", name: "lint", state: "passed" },
        { id: "2", name: "test", state: "pending" },
      ],
    });
    await observer.snapshot({
      ...initial,
      checksState: "failed",
      checks: [
        { id: "1", name: "lint", state: "passed" },
        { id: "2", name: "test", state: "failed" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(1));
    expect(h.turns[0]!.prompt).toContain('Check failed on aaa: "test"');
    expect(h.turns[0]!.prompt).not.toContain("Checks settled");

    // New head where an earlier check fails while another is pending, then the last pending check also fails.
    await observer.snapshot({
      ...initial,
      headSha: "bbb",
      checksState: "failed",
      checks: [
        { id: "3", name: "lint", state: "failed" },
        { id: "4", name: "test", state: "pending" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(2));
    expect(h.turns[1]!.prompt).toContain('Check failed on bbb: "lint"');

    await observer.snapshot({
      ...initial,
      headSha: "bbb",
      checksState: "failed",
      checks: [
        { id: "3", name: "lint", state: "failed" },
        { id: "4", name: "test", state: "failed" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    await vi.waitFor(() => expect(h.turns).toHaveLength(3));
    expect(h.turns[2]!.prompt).toContain('Check failed on bbb: "test"');
    expect(h.turns[2]!.prompt).not.toContain("Checks settled");

    // Subsequent identical poll emits zero wakeups.
    await observer.snapshot({
      ...initial,
      headSha: "bbb",
      checksState: "failed",
      checks: [
        { id: "3", name: "lint", state: "failed" },
        { id: "4", name: "test", state: "failed" },
      ],
    });
    await vi.advanceTimersByTimeAsync(32_000);
    expect(h.turns).toHaveLength(3);
  } finally {
    await h.close();
    await rm(home, { recursive: true, force: true });
  }
});
