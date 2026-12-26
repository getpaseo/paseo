import { describe, expect, test } from "vitest";
import {
  LiveHeartbeatCollection,
  ServerInfoStatusPayloadSchema,
  SessionEventSubscriptionSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

const HEARTBEAT = {
  id: "hb-1",
  name: "Daily probe",
  prompt: "Check status",
  cadence: { type: "cron" as const, expression: "0 8 * * *" },
  target: { type: "agent" as const, agentId: AGENT_ID },
  status: "active" as const,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  nextRunAt: "2026-12-09T08:00:00.000Z",
  lastRunAt: null,
  pausedAt: null,
  expiresAt: null,
  maxRuns: null,
};

describe("live heartbeats protocol", () => {
  test("LiveHeartbeatCollection is one partition per host ordered by createdAt then id", () => {
    expect(LiveHeartbeatCollection).toMatchObject({
      kind: "collection",
      prefix: "heartbeat.live",
      requestType: "heartbeat.live.sync.request",
      responseType: "heartbeat.live.sync.response",
      updateType: "heartbeat.live.update",
    });
    expect(LiveHeartbeatCollection.key({})).toBe("host");
    expect(LiveHeartbeatCollection.itemId(HEARTBEAT)).toBe("hb-1");

    const later = { ...HEARTBEAT, id: "hb-a", createdAt: "2026-12-02T00:00:00.000Z" };
    const sameTimeSecond = { ...HEARTBEAT, id: "hb-2" };
    const sorted = [later, sameTimeSecond, HEARTBEAT].sort(LiveHeartbeatCollection.compare);
    expect(sorted.map((item) => item.id)).toEqual(["hb-1", "hb-2", "hb-a"]);
  });

  test("parses sync request, snapshot response, delta response, and live update", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "heartbeat.live.sync.request",
        requestId: "req-1",
        args: {},
        subscribe: {},
        sync: { epoch: "epoch-1", afterSeq: 3 },
      }),
    ).toMatchObject({ args: {}, sync: { epoch: "epoch-1", afterSeq: 3 } });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "heartbeat.live.sync.response",
        payload: {
          requestId: "req-1",
          subscriptionId: "sub-1",
          sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 1, reason: "no_cursor" },
          snapshot: { items: [{ seq: 1, value: HEARTBEAT }], meta: null },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: { snapshot: { items: [{ seq: 1, value: HEARTBEAT }], meta: null } },
    });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "heartbeat.live.sync.response",
        payload: {
          requestId: "req-2",
          subscriptionId: "sub-1",
          sync: { mode: "changes", epoch: "epoch-1", headSeq: 2 },
          delta: { upserts: [], removals: [{ id: "hb-1", seq: 2 }] },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: { delta: { upserts: [], removals: [{ id: "hb-1", seq: 2 }] } },
    });

    const update = {
      subscriptionId: "sub-1",
      epoch: "epoch-1",
      prevSeq: 1,
      seq: 2,
      event: { upserts: [{ seq: 2, value: { ...HEARTBEAT, status: "paused" } }], removals: [] },
    };
    expect(
      SessionOutboundMessageSchema.parse({ type: "heartbeat.live.update", payload: update }),
    ).toMatchObject({ payload: update });

    expect(SessionEventSubscriptionSchema.safeParse("heartbeat.live.update").success).toBe(false);
  });

  test("announces liveHeartbeats as an optional server_info feature", () => {
    const parse = (features: Record<string, boolean>) =>
      ServerInfoStatusPayloadSchema.parse({ status: "server_info", serverId: "s", features })
        .features?.liveHeartbeats;

    expect(parse({ liveHeartbeats: true })).toBe(true);
    expect(parse({})).toBeUndefined();
  });
});
