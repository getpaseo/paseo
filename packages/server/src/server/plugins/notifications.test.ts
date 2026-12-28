import { describe, expect, it, vi } from "vitest";
import {
  MAX_PLUGIN_NOTIFICATION_BODY_CHARS,
  MAX_PLUGIN_NOTIFICATION_DATA_BYTES,
  MAX_PLUGIN_NOTIFICATION_KEY_CHARS,
  MAX_PLUGIN_NOTIFICATION_OPEN_BYTES,
  MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS,
  MAX_PLUGIN_NOTIFICATION_TITLE_CHARS,
  PLUGIN_NOTIFICATION_BURST_CAPACITY,
  PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY,
  PLUGIN_NOTIFICATION_CEILING_REFILL_INTERVAL_MS,
  PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS,
  PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS,
  PluginNotificationDispatcher,
  type PluginNotificationDelivery,
  type ValidatedPluginNotification,
} from "./notifications.js";

function createTestDispatcher(initialNowMs = 1_000_000) {
  let nowMs = initialNowMs;
  let nextId = 0;
  const delivered: ValidatedPluginNotification[] = [];
  let watchedAgentId: string | null = null;
  const dispatcher = new PluginNotificationDispatcher({
    now: () => nowMs,
    createId: () => `notif-${++nextId}`,
    deliver: async (notification) => {
      if (notification.open?.type === "agent" && notification.open.agentId === watchedAgentId) {
        return { status: "suppressed", reason: "focused" };
      }
      delivered.push(notification);
      return { status: "delivered" };
    },
  });
  return {
    dispatcher,
    delivered,
    watchAgent: (agentId: string | null) => {
      watchedAgentId = agentId;
    },
    advanceTime: (deltaMs: number) => {
      nowMs += deltaMs;
    },
  };
}

describe("PluginNotificationDispatcher", () => {
  it("validates title, body, key, open target, and 1024-byte JSON data limit", async () => {
    const { dispatcher, delivered } = createTestDispatcher();

    await expect(dispatcher.dispatch("plugin-a", { title: "   ", body: "valid" })).rejects.toThrow(
      "Plugin notification title is required",
    );

    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        key: "k".repeat(MAX_PLUGIN_NOTIFICATION_KEY_CHARS + 1),
      }),
    ).rejects.toThrow(`must be 1 to ${MAX_PLUGIN_NOTIFICATION_KEY_CHARS} characters`);

    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        open: { type: "agent", agentId: "   " },
      }),
    ).rejects.toThrow(
      `open.agentId must be 1 to ${MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS} characters`,
    );

    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        open: { type: "agent", agentId: "a".repeat(MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS + 1) },
      }),
    ).rejects.toThrow(
      `open.agentId must be 1 to ${MAX_PLUGIN_NOTIFICATION_OPEN_ID_CHARS} characters`,
    );

    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        open: {
          type: "screen",
          screenId: "main",
          params: { log: "z".repeat(MAX_PLUGIN_NOTIFICATION_OPEN_BYTES) },
        },
      }),
    ).rejects.toThrow(`open must not exceed ${MAX_PLUGIN_NOTIFICATION_OPEN_BYTES} UTF-8 bytes`);

    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        open: { type: "screen", screenId: "main", params: { bad: 123 } },
      }),
    ).rejects.toThrow("open.params must be an object of strings");

    const oversizedData = {
      blob: "a".repeat(MAX_PLUGIN_NOTIFICATION_DATA_BYTES),
    };
    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        data: oversizedData,
      }),
    ).rejects.toThrow(`must not exceed ${MAX_PLUGIN_NOTIFICATION_DATA_BYTES} UTF-8 bytes`);

    // Multibyte UTF-8 characters count by UTF-8 byte length, not JS string length
    const multibyteOversized = {
      emoji: "🚀".repeat(260), // 260 * 4 = 1040 UTF-8 bytes (> 1024)
    };
    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "valid",
        body: "valid",
        data: multibyteOversized,
      }),
    ).rejects.toThrow(`must not exceed ${MAX_PLUGIN_NOTIFICATION_DATA_BYTES} UTF-8 bytes`);

    expect(delivered).toEqual([]);

    const validResult = await dispatcher.dispatch("plugin-a", {
      title: "  Build finished  ",
      body: "  All checks passed  ",
      key: "  build:1  ",
      open: { type: "screen", screenId: "  report  ", params: { buildId: "1" } },
      data: { buildId: 1, ok: true },
    });
    expect(validResult).toEqual({ status: "sent", notificationId: "notif-1" });
    expect(delivered).toEqual([
      {
        pluginId: "plugin-a",
        notificationId: "notif-1",
        title: "Build finished",
        body: "All checks passed",
        open: { type: "screen", screenId: "report", params: { buildId: "1" } },
        data: { buildId: 1, ok: true },
      },
    ]);

    const longResult = await dispatcher.dispatch("plugin-a", {
      title: "T".repeat(MAX_PLUGIN_NOTIFICATION_TITLE_CHARS + 50),
      body: "Error stack line: ".repeat(120),
    });
    expect(longResult).toEqual({ status: "sent", notificationId: "notif-2" });
    expect(delivered[1]?.title.length).toBe(MAX_PLUGIN_NOTIFICATION_TITLE_CHARS);
    expect(delivered[1]?.title.endsWith("...")).toBe(true);
    expect(delivered[1]?.body.length).toBeLessThanOrEqual(MAX_PLUGIN_NOTIFICATION_BODY_CHARS);
    expect(delivered[1]?.body.endsWith("...")).toBe(true);
  });

  it("deduplicates identical (pluginId, key) within 60s and allows different plugins or expired keys", async () => {
    const { dispatcher, delivered, advanceTime } = createTestDispatcher();

    await expect(
      dispatcher.dispatch("plugin-a", { title: "First", body: "1", key: "job-1" }),
    ).resolves.toEqual({ status: "sent", notificationId: "notif-1" });

    // Same plugin + key within 60s -> deduplicated
    advanceTime(PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS - 1);
    await expect(
      dispatcher.dispatch("plugin-a", { title: "Duplicate", body: "2", key: "job-1" }),
    ).resolves.toEqual({ status: "deduplicated" });

    // Different plugin with same key -> sent
    await expect(
      dispatcher.dispatch("plugin-b", { title: "Other plugin", body: "1", key: "job-1" }),
    ).resolves.toEqual({ status: "sent", notificationId: "notif-2" });

    // After 60s window expires -> sent again
    advanceTime(1);
    await expect(
      dispatcher.dispatch("plugin-a", { title: "After expiry", body: "3", key: "job-1" }),
    ).resolves.toEqual({ status: "sent", notificationId: "notif-3" });

    // Clearing plugin state resets dedup immediately
    await expect(
      dispatcher.dispatch("plugin-a", { title: "Again", body: "4", key: "job-1" }),
    ).resolves.toEqual({ status: "deduplicated" });
    dispatcher.clearPlugin("plugin-a");
    await expect(
      dispatcher.dispatch("plugin-a", { title: "After clear", body: "5", key: "job-1" }),
    ).resolves.toEqual({ status: "sent", notificationId: "notif-4" });

    expect(delivered.map((item) => item.notificationId)).toEqual([
      "notif-1",
      "notif-2",
      "notif-3",
      "notif-4",
    ]);
  });

  it("warns and strips unknown top-level and open-target keys and drops unknown open.type while keeping security limits strict", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { dispatcher, delivered } = createTestDispatcher();

      await expect(
        dispatcher.dispatch("plugin-a", {
          title: "Build finished",
          body: "Ready",
          urgency: "high",
          open: { type: "agent", agentId: "agent-1", focus: true },
        }),
      ).resolves.toEqual({ status: "sent", notificationId: "notif-1" });

      await expect(
        dispatcher.dispatch("plugin-a", {
          title: "Future open",
          body: "Tap opens host root",
          open: { type: "terminal", terminalId: "term-1" },
        }),
      ).resolves.toEqual({ status: "sent", notificationId: "notif-2" });

      expect(delivered).toEqual([
        {
          pluginId: "plugin-a",
          notificationId: "notif-1",
          title: "Build finished",
          body: "Ready",
          open: { type: "agent", agentId: "agent-1" },
        },
        {
          pluginId: "plugin-a",
          notificationId: "notif-2",
          title: "Future open",
          body: "Tap opens host root",
        },
      ]);
      expect(warn).toHaveBeenCalledTimes(3);

      // Security/size limits still reject even when unknown keys are present.
      await expect(
        dispatcher.dispatch("plugin-a", {
          title: "Oversized",
          body: "Too big",
          urgency: "high",
          open: {
            type: "screen",
            screenId: "main",
            extraKey: "ignored",
            params: { log: "z".repeat(MAX_PLUGIN_NOTIFICATION_OPEN_BYTES) },
          },
        }),
      ).rejects.toThrow(`open must not exceed ${MAX_PLUGIN_NOTIFICATION_OPEN_BYTES} UTF-8 bytes`);
    } finally {
      warn.mockRestore();
    }
  });

  it("enforces per-plugin token-bucket rate limit (burst 10, refill 1 per 6s)", async () => {
    const { dispatcher, delivered, advanceTime } = createTestDispatcher();

    for (let i = 1; i <= PLUGIN_NOTIFICATION_BURST_CAPACITY; i++) {
      await expect(
        dispatcher.dispatch("plugin-a", { title: `Msg ${i}`, body: "ok" }),
      ).resolves.toEqual({ status: "sent", notificationId: `notif-${i}` });
    }

    // 11th in burst -> rate_limited (and does not record dedup key)
    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "Overflow",
        body: "blocked",
        key: "overflow-key",
      }),
    ).resolves.toEqual({ status: "rate_limited" });

    // Another plugin has its own bucket
    await expect(dispatcher.dispatch("plugin-b", { title: "Other", body: "ok" })).resolves.toEqual({
      status: "sent",
      notificationId: `notif-${PLUGIN_NOTIFICATION_BURST_CAPACITY + 1}`,
    });

    // Advance 6s -> 1 token refilled for plugin-a, and "overflow-key" was not burned
    advanceTime(PLUGIN_NOTIFICATION_REFILL_INTERVAL_MS);
    await expect(
      dispatcher.dispatch("plugin-a", {
        title: "Refilled",
        body: "allowed",
        key: "overflow-key",
      }),
    ).resolves.toEqual({
      status: "sent",
      notificationId: `notif-${PLUGIN_NOTIFICATION_BURST_CAPACITY + 2}`,
    });

    expect(delivered).toHaveLength(PLUGIN_NOTIFICATION_BURST_CAPACITY + 2);
  });

  it("deduplicates the same key per agent", async () => {
    const { dispatcher } = createTestDispatcher();

    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toEqual({
      status: "sent",
      notificationId: "notif-1",
    });
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-2"))).resolves.toEqual({
      status: "sent",
      notificationId: "notif-2",
    });
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toEqual({
      status: "deduplicated",
    });
  });

  it("reports a focus-suppressed send and leaves its key free for the next send", async () => {
    const { dispatcher, delivered, watchAgent } = createTestDispatcher();

    watchAgent("agent-1");
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toEqual({
      status: "suppressed",
      reason: "focused",
    });
    expect(delivered).toEqual([]);

    watchAgent(null);
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toMatchObject({
      status: "sent",
    });
    expect(delivered).toHaveLength(1);

    // The delivered send owns the key, even once the user is looking again.
    watchAgent("agent-1");
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toEqual({
      status: "deduplicated",
    });
  });

  it("rate limits sends about a focused agent", async () => {
    const { dispatcher, watchAgent } = createTestDispatcher();

    watchAgent("agent-1");
    for (let i = 0; i < PLUGIN_NOTIFICATION_BURST_CAPACITY; i++) {
      await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toEqual({
        status: "suppressed",
        reason: "focused",
      });
    }
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toEqual({
      status: "rate_limited",
    });
  });

  it("delivers one of two concurrent sends with the same key", async () => {
    const { dispatcher, delivered } = createTestDispatcher();

    const results = await Promise.all([
      dispatcher.dispatch("plugin-a", aboutAgent("agent-1")),
      dispatcher.dispatch("plugin-a", aboutAgent("agent-1")),
    ]);

    expect(results.map((result) => result.status)).toEqual(["sent", "deduplicated"]);
    expect(delivered).toHaveLength(1);
  });

  it("a send waits to learn whether an earlier one with its key reached anyone", async () => {
    const deliveries = [
      Promise.withResolvers<PluginNotificationDelivery>(),
      Promise.withResolvers<PluginNotificationDelivery>(),
    ];
    const pending = deliveries.map(({ promise }) => promise);
    const dispatcher = new PluginNotificationDispatcher({ deliver: () => pending.shift()! });
    const [first, second, third] = [1, 2, 3].map(() =>
      dispatcher.dispatch("plugin-a", aboutAgent("agent-1")),
    );

    deliveries[0].resolve({ status: "suppressed", reason: "focused" });
    await expect(first).resolves.toEqual({ status: "suppressed", reason: "focused" });
    deliveries[1].resolve({ status: "delivered" });
    await expect(second).resolves.toMatchObject({ status: "sent" });
    await expect(third).resolves.toEqual({ status: "deduplicated" });
  });

  it("a send waiting for another is still a duplicate of it after the plugin is unloaded", async () => {
    const delivery = Promise.withResolvers<PluginNotificationDelivery>();
    const dispatcher = new PluginNotificationDispatcher({ deliver: () => delivery.promise });
    const send = () => dispatcher.dispatch("plugin-a", aboutAgent("agent-1"));
    const first = send();
    const waiting = send();

    dispatcher.clearPlugin("plugin-a");
    delivery.resolve({ status: "delivered" });

    await expect(first).resolves.toMatchObject({ status: "sent" });
    await expect(waiting).resolves.toEqual({ status: "deduplicated" });
    // What was sent before the unload does not count against the plugin once it is loaded again.
    await expect(send()).resolves.toMatchObject({ status: "sent" });
  });

  it("keeps a noisy agent from spending another agent's or the plugin's rate limit", async () => {
    const { dispatcher } = createTestDispatcher();

    for (let i = 0; i < PLUGIN_NOTIFICATION_BURST_CAPACITY; i++) {
      await dispatcher.dispatch("plugin-a", aboutAgent("noisy", `loop-${i}`));
    }
    for (let i = 0; i < PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY; i++) {
      await expect(
        dispatcher.dispatch("plugin-a", aboutAgent("noisy", `rejected-${i}`)),
      ).resolves.toEqual({ status: "rate_limited" });
    }

    // Only the noisy agent's delivered sends count toward the ceiling.
    const remaining =
      PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY - PLUGIN_NOTIFICATION_BURST_CAPACITY;
    for (let i = 0; i < remaining; i++) {
      await expect(
        dispatcher.dispatch("plugin-a", aboutAgent(`quiet-${i}`)),
      ).resolves.toMatchObject({ status: "sent" });
    }
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("one-too-many"))).resolves.toEqual({
      status: "rate_limited",
    });
    await expect(
      dispatcher.dispatch("plugin-a", { title: "Plugin update", body: "ok" }),
    ).resolves.toMatchObject({ status: "sent" });
  });

  it("stops a plugin that rotates agent ids at the plugin-wide ceiling", async () => {
    const { dispatcher, delivered, advanceTime } = createTestDispatcher();

    await sendAboutDistinctAgents(dispatcher, PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY);
    expect(delivered).toHaveLength(PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY);
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("fake-next"))).resolves.toEqual({
      status: "rate_limited",
    });
    await expect(dispatcher.dispatch("plugin-b", aboutAgent("agent-1"))).resolves.toMatchObject({
      status: "sent",
    });

    advanceTime(PLUGIN_NOTIFICATION_CEILING_REFILL_INTERVAL_MS);
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("fake-next"))).resolves.toMatchObject({
      status: "sent",
    });
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("fake-after"))).resolves.toEqual({
      status: "rate_limited",
    });
  });

  it("spends neither an agent's tokens nor its key on a send the ceiling rejects", async () => {
    const { dispatcher, advanceTime } = createTestDispatcher();

    await dispatcher.dispatch("plugin-a", aboutAgent("steady", "first"));
    await sendAboutDistinctAgents(dispatcher, PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY - 1);
    for (let i = 0; i < PLUGIN_NOTIFICATION_BURST_CAPACITY; i++) {
      await expect(
        dispatcher.dispatch("plugin-a", aboutAgent("steady", `blocked-${i}`)),
      ).resolves.toEqual({ status: "rate_limited" });
    }

    // Refill the ceiling by nine. The agent's own nine unspent tokens are all still there.
    advanceTime(9 * PLUGIN_NOTIFICATION_CEILING_REFILL_INTERVAL_MS);
    for (let i = 0; i < 9; i++) {
      await expect(
        dispatcher.dispatch("plugin-a", aboutAgent("steady", `blocked-${i}`)),
      ).resolves.toMatchObject({ status: "sent" });
    }
  });

  it("shares one plugin-wide dedup window and rate limit between non-agent notifications", async () => {
    const { dispatcher } = createTestDispatcher();
    const untargeted = { title: "Done", body: "ok", key: "tests-passed" };
    const workspace = { ...untargeted, open: { type: "workspace", workspaceId: "ws-1" } };
    const screen = { ...untargeted, open: { type: "screen", screenId: "report" } };

    await expect(dispatcher.dispatch("plugin-a", untargeted)).resolves.toMatchObject({
      status: "sent",
    });
    await expect(dispatcher.dispatch("plugin-a", workspace)).resolves.toEqual({
      status: "deduplicated",
    });
    await expect(dispatcher.dispatch("plugin-a", screen)).resolves.toEqual({
      status: "deduplicated",
    });

    for (let i = 1; i < PLUGIN_NOTIFICATION_BURST_CAPACITY; i++) {
      await dispatcher.dispatch("plugin-a", { ...workspace, key: `build-${i}` });
    }
    await expect(dispatcher.dispatch("plugin-a", { ...screen, key: "one-more" })).resolves.toEqual({
      status: "rate_limited",
    });
  });

  it("forgets scopes once their dedup window has passed and their bucket has refilled", async () => {
    const { dispatcher, advanceTime } = createTestDispatcher();

    for (let i = 0; i < PLUGIN_NOTIFICATION_BURST_CAPACITY; i++) {
      await dispatcher.dispatch("plugin-a", aboutAgent("noisy", `loop-${i}`));
    }
    await dispatcher.dispatch("plugin-a", aboutAgent("ephemeral"));
    advanceTime(PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS - 1);
    await dispatcher.dispatch("plugin-a", aboutAgent("later"));
    expect(dispatcher.trackedScopeCount("plugin-a")).toBe(3);

    advanceTime(1);
    await dispatcher.dispatch("plugin-a", aboutAgent("latest"));
    expect(dispatcher.trackedScopeCount("plugin-a")).toBe(2);
  });

  it("tracks a bounded number of scopes however many agent ids a plugin uses", async () => {
    const { dispatcher, advanceTime } = createTestDispatcher();
    const mostSendsPerDedupWindow =
      PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY +
      PLUGIN_NOTIFICATION_DEDUP_WINDOW_MS / PLUGIN_NOTIFICATION_CEILING_REFILL_INTERVAL_MS;
    let mostTracked = 0;

    for (let i = 0; i < 3_000; i++) {
      await dispatcher.dispatch("plugin-a", aboutAgent(`agent-${i}`));
      mostTracked = Math.max(mostTracked, dispatcher.trackedScopeCount("plugin-a"));
      advanceTime(100);
    }

    expect(mostTracked).toBeGreaterThan(PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY);
    expect(mostTracked).toBeLessThanOrEqual(mostSendsPerDedupWindow);
  });

  it("drops every scope of an unloaded plugin and keeps other plugins' scopes", async () => {
    const { dispatcher } = createTestDispatcher();

    await dispatcher.dispatch("plugin-a", { title: "Plugin update", body: "ok" });
    await dispatcher.dispatch("plugin-a", aboutAgent("agent-1"));
    await dispatcher.dispatch("plugin-b", aboutAgent("agent-1"));
    await sendAboutDistinctAgents(dispatcher, PLUGIN_NOTIFICATION_CEILING_BURST_CAPACITY);
    dispatcher.clearPlugin("plugin-a");

    expect(dispatcher.trackedScopeCount("plugin-a")).toBe(0);
    await expect(dispatcher.dispatch("plugin-a", aboutAgent("agent-1"))).resolves.toMatchObject({
      status: "sent",
    });
    await expect(dispatcher.dispatch("plugin-b", aboutAgent("agent-1"))).resolves.toEqual({
      status: "deduplicated",
    });
  });
});

async function sendAboutDistinctAgents(dispatcher: PluginNotificationDispatcher, count: number) {
  for (let i = 0; i < count; i++) {
    await dispatcher.dispatch("plugin-a", aboutAgent(`fake-${i}`));
  }
}

function aboutAgent(agentId: string, key = "tests-passed") {
  return { title: "Done", body: "ok", key, open: { type: "agent", agentId } };
}
