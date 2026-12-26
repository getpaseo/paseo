import { describe, expect, it } from "vitest";
import type {
  FetchAgentTimelineOptions,
  FetchAgentTimelinePayload,
} from "../daemon-client-core.js";
import {
  DEFAULT_TIMELINE_PAGE_LIMIT,
  fetchAllAgentTimeline,
  iterateAgentTimelinePages,
} from "./index.js";

function makePage(
  seqs: number[],
  overrides: Partial<FetchAgentTimelinePayload> = {},
): FetchAgentTimelinePayload {
  const epoch = overrides.epoch ?? "epoch-1";
  const first = seqs[0];
  const last = seqs.at(-1);
  return {
    requestId: "req-1",
    agentId: "agent-1",
    agent: null,
    direction: "tail",
    projection: "projected",
    epoch,
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: last ?? 0, nextSeq: (last ?? 0) + 1 },
    startCursor: first !== undefined ? { epoch, seq: first } : null,
    endCursor: last !== undefined ? { epoch, seq: last } : null,
    hasOlder: false,
    hasNewer: false,
    error: null,
    entries: seqs.map((seq) => ({
      provider: "codex" as const,
      item: { type: "user_message" as const, text: `row-${seq}` },
      timestamp: `2026-01-01T00:00:${String(seq % 60).padStart(2, "0")}Z`,
      seqStart: seq,
      seqEnd: seq,
      sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
      collapsed: [],
    })),
    ...overrides,
  };
}

async function collectPages(iterable: AsyncIterable<FetchAgentTimelinePayload>) {
  const pages: FetchAgentTimelinePayload[] = [];
  for await (const page of iterable) pages.push(page);
  return pages;
}

function pageSeqs(pages: readonly FetchAgentTimelinePayload[]): number[][] {
  return pages.map((page) => page.entries.map((entry) => entry.seqStart));
}

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      { once: true },
    );
  });
}

describe("iterateAgentTimelinePages", () => {
  it("walks backward (tail -> before) with bounded limits and never sends limit 0", async () => {
    const requests: FetchAgentTimelineOptions[] = [];
    const queue = [
      makePage([4, 5], { direction: "tail", hasOlder: true }),
      makePage([2, 3], { direction: "before", hasOlder: true }),
      makePage([1], { direction: "before", hasOlder: false }),
    ];
    const pages = await collectPages(
      iterateAgentTimelinePages(
        async (opts) => {
          requests.push(opts);
          return queue.shift()!;
        },
        { limit: 2, projection: "projected" },
      ),
    );
    expect(pageSeqs(pages)).toEqual([[4, 5], [2, 3], [1]]);
    expect(requests).toEqual([
      { direction: "tail", limit: 2, projection: "projected" },
      {
        direction: "before",
        cursor: { epoch: "epoch-1", seq: 4 },
        limit: 2,
        projection: "projected",
      },
      {
        direction: "before",
        cursor: { epoch: "epoch-1", seq: 2 },
        limit: 2,
        projection: "projected",
      },
    ]);
  });

  it("walks forward (after) from a cursor using strictly increasing endCursor, including empty retirement pages", async () => {
    const requests: FetchAgentTimelineOptions[] = [];
    const queue = [
      makePage([3, 4], { direction: "after", hasOlder: true, hasNewer: true }),
      makePage([], {
        direction: "after",
        startCursor: { epoch: "epoch-1", seq: 5 },
        endCursor: { epoch: "epoch-1", seq: 6 },
        hasNewer: true,
      }),
      makePage([7], { direction: "after", hasOlder: true, hasNewer: false }),
    ];
    const pages = await collectPages(
      iterateAgentTimelinePages(
        async (opts) => {
          requests.push(opts);
          return queue.shift()!;
        },
        { cursor: { epoch: "epoch-1", seq: 2 } },
      ),
    );
    expect(pageSeqs(pages)).toEqual([[3, 4], [], [7]]);
    expect(requests).toEqual([
      {
        direction: "after",
        cursor: { epoch: "epoch-1", seq: 2 },
        limit: DEFAULT_TIMELINE_PAGE_LIMIT,
      },
      {
        direction: "after",
        cursor: { epoch: "epoch-1", seq: 4 },
        limit: DEFAULT_TIMELINE_PAGE_LIMIT,
      },
      {
        direction: "after",
        cursor: { epoch: "epoch-1", seq: 6 },
        limit: DEFAULT_TIMELINE_PAGE_LIMIT,
      },
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid limit %s and tail+cursor without issuing an RPC",
    async (limit) => {
      let calls = 0;
      const fetch = async () => {
        calls += 1;
        return makePage([1]);
      };
      await expect(collectPages(iterateAgentTimelinePages(fetch, { limit }))).rejects.toThrow(
        RangeError,
      );
      await expect(
        collectPages(
          iterateAgentTimelinePages(fetch, {
            direction: "tail",
            cursor: { epoch: "epoch-1", seq: 5 },
          }),
        ),
      ).rejects.toThrow(RangeError);
      expect(calls).toBe(0);
    },
  );

  it.each([
    ["reset", makePage([2], { reset: true })],
    ["staleCursor", makePage([2], { staleCursor: true })],
    ["gap", makePage([2], { gap: true })],
    ["missing startCursor with hasOlder", makePage([2], { hasOlder: true, startCursor: null })],
    [
      "wrong startCursor epoch",
      makePage([2], { hasOlder: true, startCursor: { epoch: "other", seq: 2 } }),
    ],
    [
      "zero startCursor seq",
      makePage([2], { hasOlder: true, startCursor: { epoch: "epoch-1", seq: 0 } }),
    ],
    [
      "startCursor past first entry",
      makePage([2], { hasOlder: true, startCursor: { epoch: "epoch-1", seq: 3 } }),
    ],
  ])("rejects invalid backward page: %s", async (_label, response) => {
    await expect(collectPages(iterateAgentTimelinePages(async () => response))).rejects.toThrow();
  });

  it("rejects non-monotonic cursors and mid-walk epoch changes in both directions", async () => {
    for (const second of [
      makePage([5], { direction: "before", hasOlder: true }),
      makePage([6], { direction: "before", hasOlder: true }),
      makePage([3], { direction: "before", epoch: "epoch-2", hasOlder: false }),
    ]) {
      const queue = [makePage([5], { direction: "tail", hasOlder: true }), second];
      await expect(
        collectPages(iterateAgentTimelinePages(async () => queue.shift()!)),
      ).rejects.toThrow();
    }

    const start = { epoch: "epoch-1", seq: 2 };
    for (const responses of [
      [
        makePage([2], {
          direction: "after",
          endCursor: { epoch: "epoch-1", seq: 2 },
          hasNewer: true,
        }),
      ],
      [
        makePage([1], {
          direction: "after",
          endCursor: { epoch: "epoch-1", seq: 1 },
          hasNewer: true,
        }),
      ],
      [makePage([3], { direction: "after", endCursor: null, hasNewer: true })],
      [
        makePage([3], { direction: "after", hasNewer: true }),
        makePage([4], { direction: "after", epoch: "epoch-2", hasNewer: false }),
      ],
    ]) {
      const queue = [...responses];
      await expect(
        collectPages(
          iterateAgentTimelinePages(async () => queue.shift()!, {
            direction: "after",
            cursor: start,
          }),
        ),
      ).rejects.toThrow();
    }
  });

  it("honors AbortSignal before start, between pages, and during an in-flight RPC", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preCalls = 0;
    await expect(
      collectPages(
        iterateAgentTimelinePages(
          async () => {
            preCalls += 1;
            return makePage([1]);
          },
          { signal: preAborted.signal },
        ),
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(preCalls).toBe(0);

    const between = new AbortController();
    let betweenCalls = 0;
    const yielded: number[] = [];
    const fetchBetween = async () => {
      betweenCalls += 1;
      return makePage([betweenCalls === 1 ? 2 : 1], { hasOlder: betweenCalls === 1 });
    };
    const walkBetween = async () => {
      for await (const page of iterateAgentTimelinePages(fetchBetween, {
        signal: between.signal,
      })) {
        yielded.push(page.entries[0]!.seqStart);
        between.abort();
      }
    };
    await expect(walkBetween()).rejects.toMatchObject({ name: "AbortError" });
    expect(yielded).toEqual([2]);
    expect(betweenCalls).toBe(1);

    const inFlight = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const pending = collectPages(
      iterateAgentTimelinePages(
        async (opts) => {
          seenSignal = opts.signal;
          return waitForAbort(opts.signal);
        },
        { signal: inFlight.signal },
      ),
    );
    inFlight.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(seenSignal).toBe(inFlight.signal);
  });
});

describe("fetchAllAgentTimeline", () => {
  it("buffers pages chronologically without limit 0 and honors maxEntries truncation and exact fit", async () => {
    const requests: FetchAgentTimelineOptions[] = [];
    const fullQueue = [
      makePage([4, 5], { direction: "tail", hasOlder: true }),
      makePage([2, 3], { direction: "before", hasOlder: true }),
      makePage([1], { direction: "before", hasOlder: false }),
    ];
    const full = await fetchAllAgentTimeline(
      async (opts) => {
        requests.push(opts);
        return fullQueue.shift()!;
      },
      { pageSize: 2, projection: "projected" },
    );
    expect(full.entries.map((e) => e.seqStart)).toEqual([1, 2, 3, 4, 5]);
    expect(full).toMatchObject({
      startCursor: { epoch: "epoch-1", seq: 1 },
      endCursor: { epoch: "epoch-1", seq: 5 },
      hasOlder: false,
      truncated: false,
      pageCount: 3,
    });
    expect(requests.every((r) => r.limit === 2)).toBe(true);

    requests.length = 0;
    const cappedQueue = [
      makePage([4, 5], { direction: "tail", hasOlder: true }),
      makePage([2, 3], { direction: "before", hasOlder: true }),
    ];
    const capped = await fetchAllAgentTimeline(
      async (opts) => {
        requests.push(opts);
        return cappedQueue.shift()!;
      },
      { pageSize: 2, maxEntries: 3 },
    );
    expect(capped.entries.map((e) => e.seqStart)).toEqual([3, 4, 5]);
    expect(capped).toMatchObject({
      startCursor: { epoch: "epoch-1", seq: 3 },
      endCursor: { epoch: "epoch-1", seq: 5 },
      hasOlder: true,
      truncated: true,
      pageCount: 2,
    });

    const exactQueue = [
      makePage([3, 4], { direction: "tail", hasOlder: true }),
      makePage([1, 2], { direction: "before", hasOlder: false }),
    ];
    const exact = await fetchAllAgentTimeline(async () => exactQueue.shift()!, {
      pageSize: 2,
      maxEntries: 4,
    });
    expect(exact).toMatchObject({ hasOlder: false, truncated: false, pageCount: 2 });

    requests.length = 0;
    const smallCap = await fetchAllAgentTimeline(
      async (opts) => {
        requests.push(opts);
        return makePage([4, 5], { direction: "tail", hasOlder: true });
      },
      { maxEntries: 2 },
    );
    expect(requests).toEqual([{ direction: "tail", limit: 2 }]);
    expect(smallCap).toMatchObject({ hasOlder: true, truncated: true });
  });

  it("respects AbortSignal and rejects invalid maxEntries", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchAllAgentTimeline(async () => makePage([1]), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      fetchAllAgentTimeline(async () => makePage([1]), { maxEntries: 0 }),
    ).rejects.toThrow(RangeError);
  });
});
