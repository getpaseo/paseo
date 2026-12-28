import { describe, expect, test } from "vitest";

import {
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

const BILLING = {
  workspaceId: "ws-billing",
  projectId: "proj-1",
  projectName: "paseo",
  name: "billing-retry",
  branch: "billing-retry",
  archivedAt: "2026-12-01T10:00:00.000Z",
  agents: [{ id: "agent-1", title: "Fix backoff", provider: "codex" }],
  background: false,
};

const RECEIPTS = { ...BILLING, workspaceId: "ws-receipts", archivedAt: "2026-12-02T10:00:00.000Z" };

const REVIEW = {
  id: "agent-2",
  title: "Review",
  provider: "claude",
  archivedAt: "2026-12-02T09:00:00.000Z",
};

describe("archive heads protocol", () => {
  test("the workspace head is one partition per host, newest archive first", () => {
    expect(ArchivedWorkspaceHead).toMatchObject({
      kind: "collection",
      requestType: "workspace.archive.sync.request",
      responseType: "workspace.archive.sync.response",
      updateType: "workspace.archive.update",
    });
    expect(ArchivedWorkspaceHead.key({})).toBe("head");
    expect(ArchivedWorkspaceHead.itemId(BILLING)).toBe("ws-billing");
    expect(ArchivedWorkspaceHead.compare?.(RECEIPTS, BILLING)).toBeLessThan(0);
  });

  test("the agent head is one partition per workspace, newest archive first", () => {
    expect(ArchivedAgentHead).toMatchObject({
      kind: "collection",
      requestType: "agent.archive.sync.request",
      updateType: "agent.archive.update",
    });
    expect(ArchivedAgentHead.key({ workspaceId: "ws-billing" })).toBe("ws-billing");
    expect(ArchivedAgentHead.itemId(REVIEW)).toBe("agent-2");
  });

  test("a client subscribes to a head and resumes it by cursor", () => {
    expect(
      SessionInboundMessageSchema.parse({
        type: "workspace.archive.sync.request",
        requestId: "req-1",
        args: {},
        subscribe: {},
        sync: { epoch: "epoch-1", afterSeq: 4 },
      }),
    ).toMatchObject({ args: {}, sync: { epoch: "epoch-1", afterSeq: 4 } });
    expect(
      SessionInboundMessageSchema.parse({
        type: "agent.archive.sync.request",
        requestId: "req-2",
        args: { workspaceId: "ws-billing" },
        subscribe: {},
      }),
    ).toMatchObject({ args: { workspaceId: "ws-billing" } });
  });

  test("a head arrives as a snapshot with its meta, then as deltas", () => {
    expect(
      SessionOutboundMessageSchema.parse({
        type: "workspace.archive.sync.response",
        payload: {
          requestId: "req-1",
          subscriptionId: "sub-1",
          sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 2, reason: "no_cursor" },
          snapshot: {
            items: [
              { seq: 2, value: RECEIPTS },
              { seq: 1, value: BILLING },
            ],
            meta: { hasOlder: false, complete: true },
          },
          error: null,
        },
      }),
    ).toMatchObject({ payload: { snapshot: { meta: { hasOlder: false, complete: true } } } });

    const update = {
      subscriptionId: "sub-2",
      epoch: "epoch-1",
      prevSeq: 0,
      seq: 1,
      event: { upserts: [{ seq: 1, value: REVIEW }], removals: [] },
    };
    expect(
      SessionOutboundMessageSchema.parse({ type: "agent.archive.update", payload: update }),
    ).toMatchObject({ payload: update });
  });

  test("a workspace head row says whether the workspace ran in the background", () => {
    const { background: _background, ...withoutKind } = BILLING;
    expect(
      SessionOutboundMessageSchema.safeParse({
        type: "workspace.archive.update",
        payload: {
          epoch: "epoch-1",
          prevSeq: 0,
          seq: 1,
          event: { upserts: [{ seq: 1, value: withoutKind }], removals: [] },
        },
      }).success,
    ).toBe(false);
  });

  test("the list request continues after a given archive, and older clients omit it", () => {
    const before = { archivedAt: BILLING.archivedAt, workspaceId: BILLING.workspaceId };
    expect(
      SessionInboundMessageSchema.parse({
        type: "workspace.archive.list.request",
        requestId: "req-3",
        limit: 50,
        before,
      }),
    ).toMatchObject({ before });
    expect(
      SessionInboundMessageSchema.parse({
        type: "workspace.archive.list.request",
        requestId: "req-4",
        limit: 50,
      }),
    ).not.toHaveProperty("before");
  });

  test("a host announces archive heads, and an older host leaves the feature out", () => {
    const parse = (features: Record<string, boolean>) =>
      ServerInfoStatusPayloadSchema.parse({ status: "server_info", serverId: "s", features })
        .features?.archiveHeads;

    expect(parse({ archiveHeads: true })).toBe(true);
    expect(parse({ workspaceArchiveList: true })).toBeUndefined();
  });
});
