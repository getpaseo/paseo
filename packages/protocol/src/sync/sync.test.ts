import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { defineSyncCollection, defineSyncStream } from "./descriptor.js";
import { AgentQueueCollection } from "./resources.js";
import { defineSyncCollectionSchemas, defineSyncStreamSchemas } from "./schemas.js";

interface Row {
  seq: number;
  text: string;
}

const Timeline = defineSyncStream<
  "test.timeline",
  { agentId: string },
  { rows: Row[] },
  { rows: Row[]; retireFromSeq?: number },
  { kind: "row"; row: Row } | { kind: "retire"; fromSeq: number }
>({ prefix: "test.timeline", key: ({ agentId }) => agentId });

const RowSchema = z.object({ seq: z.number(), text: z.string() });
const TimelineSchemas = defineSyncStreamSchemas({
  resource: Timeline,
  args: z.object({ agentId: z.string() }),
  snapshot: z.object({ rows: z.array(RowSchema) }),
  delta: z.object({ rows: z.array(RowSchema), retireFromSeq: z.number().optional() }),
  live: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("row"), row: RowSchema }),
    z.object({ kind: z.literal("retire"), fromSeq: z.number() }),
  ]),
});

const Directory = defineSyncCollection<
  "test.directory",
  { includeBackground?: boolean },
  { id: string; title: string }
>({
  prefix: "test.directory",
  key: ({ includeBackground }) => (includeBackground ? "all" : "foreground"),
  itemId: (item) => item.id,
});
const DirectorySchemas = defineSyncCollectionSchemas({
  resource: Directory,
  args: z.object({ includeBackground: z.boolean().optional() }),
  item: z.object({ id: z.string(), title: z.string() }),
});

describe("sync descriptors", () => {
  test("derive message types from the prefix and keep args nested", () => {
    expect(Timeline).toMatchObject({
      kind: "stream",
      prefix: "test.timeline",
      requestType: "test.timeline.sync.request",
      responseType: "test.timeline.sync.response",
      updateType: "test.timeline.update",
    });
    expect(Timeline.key({ agentId: "a" })).toBe("a");
    expect(Directory.key({})).toBe(Directory.key({ includeBackground: false }));
    expect(Directory.itemId({ id: "x", title: "X" })).toBe("x");
    expect("compare" in Directory).toBe(false);
    expect(AgentQueueCollection.kind).toBe("collection");
  });

  test("descriptor modules import neither zod nor messages.ts at runtime", () => {
    for (const file of ["descriptor.ts", "resources.ts"]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      const runtimeImports = [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gm)];
      expect(runtimeImports.map((match) => match[1])).not.toContain("zod");
      expect(runtimeImports.map((match) => match[1])).not.toContain("../messages.js");
    }
  });
});

describe("sync schemas", () => {
  test("requests carry nested args, an optional cursor, subscription and page", () => {
    const request = {
      type: "test.timeline.sync.request",
      requestId: "r1",
      args: { agentId: "a" },
      subscribe: {},
      sync: { epoch: "e1", afterSeq: 4 },
      page: { direction: "before", cursor: 10, limit: 50, wholeTurns: true },
    };
    expect(TimelineSchemas.request.parse(request)).toEqual(request);
    expect(
      TimelineSchemas.request.safeParse({ ...request, args: undefined, agentId: "a" }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.request.safeParse({ ...request, page: { direction: "sideways" } }).success,
    ).toBe(false);
    expect(
      TimelineSchemas.request.safeParse({ ...request, sync: { epoch: "e1", afterSeq: -1 } })
        .success,
    ).toBe(false);
  });

  test("responses carry sync metadata with either a snapshot or a delta", () => {
    const snapshot = {
      type: "test.timeline.sync.response",
      payload: {
        requestId: "r1",
        subscriptionId: "s1",
        sync: {
          mode: "snapshot",
          epoch: "e1",
          headSeq: 9,
          startSeq: 5,
          hasOlder: true,
          reason: "epoch_changed",
        },
        snapshot: { rows: [{ seq: 5, text: "hi" }] },
        error: null,
      },
    };
    expect(TimelineSchemas.response.parse(snapshot)).toEqual(snapshot);

    const changes = {
      type: "test.timeline.sync.response",
      payload: {
        requestId: "r2",
        sync: { mode: "changes", epoch: "e1", headSeq: 12, hasNewer: true },
        delta: { rows: [{ seq: 10, text: "next" }], retireFromSeq: 7 },
        error: null,
      },
    };
    expect(TimelineSchemas.response.parse(changes)).toEqual(changes);

    const failure = {
      type: "test.timeline.sync.response",
      payload: { requestId: "r3", error: "Agent not found" },
    };
    expect(TimelineSchemas.response.parse(failure)).toEqual(failure);
    const refusal = {
      type: "test.timeline.sync.response",
      payload: { requestId: "r4", error: "Agent not found", errorCode: "not_found" },
    };
    expect(TimelineSchemas.response.parse(refusal)).toEqual(refusal);
    const laterCode = { ...refusal, payload: { ...refusal.payload, errorCode: "added_later" } };
    expect(TimelineSchemas.response.parse(laterCode)).toEqual(laterCode);
    expect(
      TimelineSchemas.response.safeParse({
        ...changes,
        payload: { ...changes.payload, sync: { ...changes.payload.sync, mode: "unchanged" } },
      }).success,
    ).toBe(false);
  });

  test("updates require epoch, prevSeq and seq around the live event", () => {
    const update = {
      type: "test.timeline.update",
      payload: {
        subscriptionId: "s1",
        epoch: "e1",
        prevSeq: 9,
        seq: 10,
        event: { kind: "retire", fromSeq: 3 },
      },
    };
    expect(TimelineSchemas.update.parse(update)).toEqual(update);
    const { prevSeq: _prevSeq, ...withoutPrevSeq } = update.payload;
    expect(TimelineSchemas.update.safeParse({ ...update, payload: withoutPrevSeq }).success).toBe(
      false,
    );
  });

  test("collections send versioned items, tombstones and null metadata by default", () => {
    const response = {
      type: "test.directory.sync.response",
      payload: {
        requestId: "r1",
        sync: { mode: "changes", epoch: "e1", headSeq: 3 },
        delta: {
          upserts: [{ seq: 2, value: { id: "a", title: "A" } }],
          removals: [{ id: "b", seq: 3 }],
        },
        error: null,
      },
    };
    expect(DirectorySchemas.response.parse(response)).toEqual(response);
    expect(
      DirectorySchemas.response.parse({
        type: "test.directory.sync.response",
        payload: {
          requestId: "r2",
          sync: { mode: "snapshot", epoch: "e1", headSeq: 3 },
          snapshot: { items: [], meta: null },
          error: null,
        },
      }).payload.snapshot,
    ).toEqual({ items: [], meta: null });
    expect(
      DirectorySchemas.update.parse({
        type: "test.directory.update",
        payload: {
          epoch: "e1",
          prevSeq: 3,
          seq: 4,
          event: { upserts: [], removals: [{ id: "a", seq: 4 }] },
        },
      }).payload.event,
    ).toEqual({ upserts: [], removals: [{ id: "a", seq: 4 }] });
  });

  test("schemas stay structural so zod-aot can compile them", () => {
    const forbidden = new Set(["transform", "pipe", "catch", "preprocess"]);
    const visit = (schema: z.ZodType, path: string): void => {
      const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
      expect(forbidden.has(String(def.type)), path).toBe(false);
      for (const value of Object.values(def)) {
        if (value instanceof z.ZodType) visit(value, path);
        if (value && typeof value === "object" && !(value instanceof z.ZodType)) {
          for (const [key, child] of Object.entries(value)) {
            if (child instanceof z.ZodType) visit(child, `${path}.${key}`);
          }
        }
      }
    };
    for (const schemas of [TimelineSchemas, DirectorySchemas]) {
      visit(schemas.request, "request");
      visit(schemas.response, "response");
      visit(schemas.update, "update");
    }
  });
});
