import type { SessionInfo, SessionMessageInfo } from "@opencode/client";
import { V2Harness } from "./v2-harness.js";
import { SessionChildren } from "../v2/children.js";
import { V2Timeline } from "../v2/timeline.js";

const mode = process.argv[2];
if (mode !== "timeline" && mode !== "children")
  throw new Error("Mode must be timeline or children");
if (!global.gc) throw new Error("Run with --expose-gc");

function makeMessages(prefix: string, count: number, chunkSize: number): SessionMessageInfo[] {
  const result: SessionMessageInfo[] = [];
  for (let i = 0; i < count; i++) {
    const pad = String.fromCharCode(65 + (i % 26));
    result.push(
      {
        id: `${prefix}-u-${i}`,
        type: "user",
        text: `${prefix}-user-${i}:`.padEnd(chunkSize, pad),
        time: { created: i * 10 + 1 },
      },
      {
        id: `${prefix}-a-${i}`,
        type: "assistant",
        agent: "worker",
        model: { providerID: "test", id: "model" },
        time: { created: i * 10 + 2, completed: i * 10 + 3 },
        content: [
          { type: "reasoning", text: `${prefix}-reason-${i}:`.padEnd(chunkSize, pad) },
          {
            type: "tool",
            id: `${prefix}-tool-${i}`,
            name: "read",
            state: {
              status: "completed",
              input: { path: `${prefix}/${i}.ts` },
              content: [{ type: "text", text: `${prefix}-out-${i}:`.padEnd(chunkSize, pad) }],
              metadata: {},
            },
            time: { created: i * 10 + 2, ran: i * 10 + 2, completed: i * 10 + 3 },
          },
          { type: "text", text: `${prefix}-text-${i}:`.padEnd(chunkSize, pad) },
        ],
      },
    );
  }
  return result;
}

if (mode === "timeline") {
  const timeline = new V2Timeline();
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const totalTurns = 100;
  const chunkSize = 32 * 1024;
  let emittedCount = 0;
  for (let batch = 0; batch < 10; batch++) {
    const msgs = makeMessages(`b${batch}`, totalTurns / 10, chunkSize);
    await timeline.messages(msgs, () => {
      emittedCount += 1;
    });
  }
  // Confirm settled messages are still deduplicated on replay without retaining payloads.
  const replay = makeMessages("b0", 1, 64);
  let replayedCount = 0;
  await timeline.messages(replay, () => {
    replayedCount += 1;
  });
  if (replayedCount !== 0) throw new Error(`Expected 0 replayed items, got ${replayedCount}`);
  if (emittedCount === 0) throw new Error("Expected emitted items");

  global.gc();
  global.gc();
  const retainedBytes = Math.max(0, process.memoryUsage().heapUsed - before);
  // Keep timeline alive past the measurement.
  if (typeof timeline.resetStreams !== "function") throw new Error("unreachable");
  process.stdout.write(String(retainedBytes));
} else {
  const harness = new V2Harness();
  const childCount = 20;
  const childInfos: SessionInfo[] = Array.from({ length: childCount }, (_, i) => ({
    ...harness.info,
    id: `child-${i}`,
    parentID: "session",
    title: `Worker ${i}`,
    outcome: "succeeded",
    time: { created: i + 1, updated: i + 100, idle: i + 100 },
  }));
  harness.api.session.list = async (input) => ({
    data: input?.parentID === "session" ? childInfos : [],
    cursor: {},
  });
  harness.api.session.active = async () => ({});
  harness.api.message.list = async (input) => {
    if (input.cursor) return { data: [], cursor: {} };
    // Generate messages on demand so the mock itself retains zero payloads after reconcile.
    return { data: makeMessages(input.sessionID, 10, 16 * 1024), cursor: {} };
  };
  let emitted = 0;
  const children = new SessionChildren({
    client: () => harness.api,
    id: "session",
    emit: () => {
      emitted += 1;
    },
    reconcilePermissions: async () => {},
  });
  global.gc();
  const before = process.memoryUsage().heapUsed;
  await children.reconcile("session");
  if (emitted === 0) throw new Error("Expected child events");

  global.gc();
  global.gc();
  const retainedBytes = Math.max(0, process.memoryUsage().heapUsed - before);
  children.close();
  process.stdout.write(String(retainedBytes));
}
