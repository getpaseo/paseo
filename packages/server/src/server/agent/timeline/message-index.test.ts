import { describe, expect, it } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import { SqliteTimelineBackend } from "./internal/sqlite-backend.js";
import { SqliteTimelineMessageIndex } from "./internal/sqlite-message-index.js";
import { openTestTimelineDatabase } from "./testing.js";
import type { TimelineEntry } from "./index.js";

function at(minute: number): string {
  return new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString();
}

function entry(item: AgentTimelineItem, minute = 0, turnId = "turn-1"): TimelineEntry {
  return { item, timestamp: at(minute), turnId };
}

function setup() {
  const database = openTestTimelineDatabase();
  return {
    backend: new SqliteTimelineBackend(database),
    index: new SqliteTimelineMessageIndex(database),
  };
}

/** Candidates once the index has caught up with everything written so far. */
async function candidates(index: SqliteTimelineMessageIndex, query: string) {
  index.prepare(query);
  await index.settled();
  const answer = index.prepare(query);
  return answer.candidates ? [...answer.candidates].sort() : null;
}

describe("SqliteTimelineMessageIndex", () => {
  it("narrows to agents whose messages hold every word, reading what the reader sees", async () => {
    const { backend, index } = setup();
    backend.create({ agentId: "docs" }, { epoch: "e1" });
    backend.append({ agentId: "docs" }, [
      entry({ type: "user_message", text: "Where is the rate limiter?" }),
      entry({ type: "assistant_message", text: "The **rate** limiter lives in `gateway.ts`." }),
    ]);
    backend.create({ agentId: "tools" }, { epoch: "e2" });
    backend.append({ agentId: "tools" }, [
      entry({ type: "user_message", text: "run the build" }),
      entry({ type: "reasoning", text: "the rate limiter is unrelated" }),
      entry({
        type: "tool_call",
        callId: "call-1",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "rate limiter output" },
      }),
    ]);

    expect(await candidates(index, "rate limiter")).toEqual(["docs"]);
    expect(await candidates(index, "GATEWAY")).toEqual(["docs"]);
    expect(await candidates(index, "build")).toEqual(["tools"]);
    expect(await candidates(index, "limiter nowhere")).toEqual([]);
    // Words shorter than a trigram cannot narrow; the caller reads every history instead.
    expect(await candidates(index, "is")).toBeNull();
    expect(index.prepare("is")).toMatchObject({
      latestMessageAt: new Map([
        ["docs", Date.parse(at(0))],
        ["tools", Date.parse(at(0))],
      ]),
    });
  });

  it("never waits for indexing: an agent it is behind on is a candidate without a bound", async () => {
    const { backend, index } = setup();
    backend.create({ agentId: "fresh" }, { epoch: "e1" });
    backend.append({ agentId: "fresh" }, [entry({ type: "user_message", text: "unrelated" })]);
    const first = index.prepare("deploy");
    expect(first.candidates).toEqual(new Set(["fresh"]));
    expect(first.unindexed).toEqual(new Set(["fresh"]));
    expect(first.latestMessageAt).toEqual(new Map());
    await index.settled();
    expect(index.prepare("deploy")).toMatchObject({
      candidates: new Set(),
      unindexed: new Set(),
    });
  });

  it("finds what was written after the last search, including a reply still streaming", async () => {
    const { backend, index } = setup();
    const scope = { agentId: "live" };
    backend.create(scope, { epoch: "e1" });
    backend.append(scope, [entry({ type: "user_message", text: "first prompt" }, 1)]);
    expect(await candidates(index, "deploy")).toEqual([]);

    backend.append(scope, [entry({ type: "assistant_message", text: "Starting the dep" }, 2)]);
    backend.append(scope, [entry({ type: "assistant_message", text: "loy now" }, 3)]);
    expect(await candidates(index, "deploy")).toEqual(["live"]);
    expect(index.prepare("deploy").latestMessageAt.get("live")).toBe(Date.parse(at(3)));

    backend.append(scope, [
      entry({ type: "user_message", text: "and the rollback?" }, 4, "turn-2"),
    ]);
    expect(await candidates(index, "rollback")).toEqual(["live"]);
  });

  it("treats a pasted NUL as a word break and starts no indexing once stopped", async () => {
    const { backend, index } = setup();
    backend.create({ agentId: "nul" }, { epoch: "e1" });
    backend.append({ agentId: "nul" }, [entry({ type: "user_message", text: "alpha bravo" })]);
    expect(await candidates(index, "alpha\0bravo")).toEqual(["nul"]);

    backend.append({ agentId: "nul" }, [entry({ type: "user_message", text: "charlie" }, 1, "t2")]);
    index.stop();
    expect(index.prepare("charlie").unindexed).toEqual(new Set(["nul"]));
    await index.settled();
    expect(index.prepare("charlie").unindexed).toEqual(new Set(["nul"]));
  });

  it("drops rewound messages and deleted agents", async () => {
    const { backend, index } = setup();
    const scope = { agentId: "rewound" };
    backend.create(scope, { epoch: "e1" });
    backend.append(scope, [entry({ type: "user_message", text: "keep this prompt" }, 1)]);
    backend.append(scope, [
      entry({ type: "user_message", text: "discard this prompt" }, 2, "turn-2"),
    ]);
    expect(await candidates(index, "discard")).toEqual(["rewound"]);

    const discarded = backend
      .promptRows(scope)
      .find((row) => row.item.type === "user_message" && row.item.text.startsWith("discard"))!;
    backend.retire(scope, { retireFromSeq: discarded.seqStart, selectChildren: () => [] });
    expect(await candidates(index, "discard")).toEqual([]);
    expect(await candidates(index, "keep")).toEqual(["rewound"]);

    backend.delete(scope);
    expect(await candidates(index, "keep")).toEqual([]);
    expect(index.storedAgentIds()).toEqual(new Set());
  });
});
