import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SyncedResourceCursorSchema,
  SyncedResourceSubscribeSchema,
  SyncedResourceSyncMetaSchema,
  defineSyncedResource,
} from "./synced-resource.js";
import { findStrictObjectPaths } from "./validation/wire-schema-audit.js";

describe("defineSyncedResource", () => {
  const ItemSchema = z.object({ id: z.string(), count: z.number().int().nonnegative() });
  const TestResource = defineSyncedResource({
    prefix: "test.items",
    scope: { workspaceId: z.string(), filter: z.string().optional() },
    value: z.object({ items: z.array(ItemSchema) }),
  });

  const GlobalResource = defineSyncedResource({
    prefix: "test.global",
    scope: {},
    value: z.object({ enabled: z.boolean() }),
  });

  it("derives standard list request, list response, and update type names", () => {
    expect(TestResource.prefix).toBe("test.items");
    expect(TestResource.requestType).toBe("test.items.list.request");
    expect(TestResource.responseType).toBe("test.items.list.response");
    expect(TestResource.updateType).toBe("test.items.update");
  });

  it("validates shared cursor, subscribe, and sync metadata schemas", () => {
    expect(SyncedResourceCursorSchema.parse({ generation: "gen-1", afterSeq: 0 })).toEqual({
      generation: "gen-1",
      afterSeq: 0,
    });
    expect(
      SyncedResourceCursorSchema.safeParse({ generation: "gen-1", afterSeq: -1 }).success,
    ).toBe(false);
    expect(SyncedResourceSubscribeSchema.parse({})).toEqual({});
    expect(SyncedResourceSubscribeSchema.parse({ subscriptionId: "sub-1" })).toEqual({
      subscriptionId: "sub-1",
    });
    expect(
      SyncedResourceSyncMetaSchema.parse({ mode: "unchanged", generation: "gen-1", seq: 4 }),
    ).toEqual({
      mode: "unchanged",
      generation: "gen-1",
      seq: 4,
    });
  });

  it("parses requests with optional subscribe and sync cursors", () => {
    expect(
      TestResource.requestSchema.parse({
        type: "test.items.list.request",
        requestId: "req-1",
        workspaceId: "ws-1",
      }),
    ).toEqual({
      type: "test.items.list.request",
      requestId: "req-1",
      workspaceId: "ws-1",
    });

    expect(
      TestResource.requestSchema.parse({
        type: "test.items.list.request",
        requestId: "req-2",
        workspaceId: "ws-1",
        subscribe: {},
        sync: { generation: "gen-1", afterSeq: 3 },
      }),
    ).toEqual({
      type: "test.items.list.request",
      requestId: "req-2",
      workspaceId: "ws-1",
      subscribe: {},
      sync: { generation: "gen-1", afterSeq: 3 },
    });

    expect(
      GlobalResource.requestSchema.parse({
        type: "test.global.list.request",
        requestId: "req-global",
        subscribe: { subscriptionId: "legacy-1" },
      }),
    ).toEqual({
      type: "test.global.list.request",
      requestId: "req-global",
      subscribe: { subscriptionId: "legacy-1" },
    });
  });

  it("parses snapshot, unchanged, and error responses", () => {
    expect(
      TestResource.responseSchema.parse({
        type: "test.items.list.response",
        payload: {
          requestId: "req-1",
          subscriptionId: "sub-1",
          workspaceId: "ws-1",
          sync: { mode: "snapshot", generation: "gen-1", seq: 2 },
          data: { items: [{ id: "a", count: 1 }] },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        sync: { mode: "snapshot", generation: "gen-1", seq: 2 },
        data: { items: [{ id: "a", count: 1 }] },
        error: null,
      },
    });

    expect(
      TestResource.responseSchema.parse({
        type: "test.items.list.response",
        payload: {
          requestId: "req-2",
          subscriptionId: "sub-1",
          workspaceId: "ws-1",
          sync: { mode: "unchanged", generation: "gen-1", seq: 2 },
          error: null,
        },
      }),
    ).toMatchObject({
      payload: {
        sync: { mode: "unchanged", generation: "gen-1", seq: 2 },
        error: null,
      },
    });

    expect(
      TestResource.responseSchema.parse({
        type: "test.items.list.response",
        payload: {
          requestId: "req-3",
          workspaceId: "ws-1",
          error: "Not found",
        },
      }),
    ).toMatchObject({
      payload: {
        workspaceId: "ws-1",
        error: "Not found",
      },
    });
  });

  it("parses live update messages", () => {
    expect(
      TestResource.updateSchema.parse({
        type: "test.items.update",
        payload: {
          subscriptionId: "sub-1",
          workspaceId: "ws-1",
          generation: "gen-1",
          seq: 5,
          data: { items: [] },
        },
      }),
    ).toEqual({
      type: "test.items.update",
      payload: {
        subscriptionId: "sub-1",
        workspaceId: "ws-1",
        generation: "gen-1",
        seq: 5,
        data: { items: [] },
      },
    });
  });

  it("computes deterministic, collision-free scope keys", () => {
    const key1 = TestResource.scopeKey({ workspaceId: "ws-1", filter: "open" });
    const key2 = TestResource.scopeKey({ filter: "open", workspaceId: "ws-1" });
    expect(key1).toBe(key2);

    const omitted = TestResource.scopeKey({ workspaceId: "ws-1" });
    const explicitUndefined = TestResource.scopeKey({ workspaceId: "ws-1", filter: undefined });
    expect(omitted).toBe(explicitUndefined);

    const kA = TestResource.scopeKey({ workspaceId: "a:b", filter: "c" });
    const kB = TestResource.scopeKey({ workspaceId: "a", filter: "b:c" });
    expect(kA).not.toBe(kB);

    expect(GlobalResource.scopeKey({})).toBe(GlobalResource.scopeKey({}));
  });

  it("produces pure non-strict wire schemas", () => {
    expect(findStrictObjectPaths(TestResource.requestSchema)).toEqual([]);
    expect(findStrictObjectPaths(TestResource.responseSchema)).toEqual([]);
    expect(findStrictObjectPaths(TestResource.updateSchema)).toEqual([]);
  });
});
