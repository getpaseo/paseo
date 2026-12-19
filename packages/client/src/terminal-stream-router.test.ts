import { TerminalStreamOpcode } from "@getpaseo/protocol/binary-frames/index";
import { describe, expect, test } from "vitest";

import { TerminalStreamRouter, type TerminalStreamEvent } from "./terminal-stream-router.js";

describe("terminal-stream-router", () => {
  test("normalizes old ANSI restore into the replay lifecycle", () => {
    const router = new TerminalStreamRouter();
    const events: TerminalStreamEvent[] = [];
    const payload = new TextEncoder().encode("restored screen");

    router.attach("subscription-1", "term-1", 7, (event) => events.push(event));
    router.handleFrame({
      opcode: TerminalStreamOpcode.Restore,
      slot: 7,
      payload,
    });

    expect(events).toEqual(
      ["begin", "data", "end"].map((type) => ({
        terminalId: "term-1",
        subscriptionId: "subscription-1",
        type: "replay",
        replay: type === "data" ? { type, data: payload } : { type },
      })),
    );
  });
});

test("two registrations for one terminal retain independent slots and release", () => {
  const router = new TerminalStreamRouter();
  const a: TerminalStreamEvent[] = [];
  const b: TerminalStreamEvent[] = [];
  const releaseA = router.attach("subscription-a", "same-terminal", 1, (event) => a.push(event));
  router.attach("subscription-b", "same-terminal", 2, (event) => b.push(event));
  const payload = new TextEncoder().encode("output");
  router.handleFrame({ opcode: TerminalStreamOpcode.Output, slot: 1, payload });
  router.handleFrame({ opcode: TerminalStreamOpcode.Output, slot: 2, payload });
  expect(a).toEqual([expect.objectContaining({ subscriptionId: "subscription-a" })]);
  expect(b).toEqual([expect.objectContaining({ subscriptionId: "subscription-b" })]);
  releaseA();
  router.handleFrame({ opcode: TerminalStreamOpcode.Output, slot: 1, payload });
  router.handleFrame({ opcode: TerminalStreamOpcode.Output, slot: 2, payload });
  expect(a).toHaveLength(1);
  expect(b).toHaveLength(2);
});

test("a stale disposer preserves a rebound slot after clearing slots", () => {
  const router = new TerminalStreamRouter();
  const events: TerminalStreamEvent[] = [];
  const releaseOld = router.attach("old", "old-terminal", 7, (event) => events.push(event));
  router.clearSlots();
  const releaseNew = router.attach("new", "new-terminal", 7, (event) => events.push(event));

  releaseOld();
  const payload = new TextEncoder().encode("still connected");
  const frame = { opcode: TerminalStreamOpcode.Output, slot: 7, payload };
  router.handleFrame(frame);

  expect(events).toEqual([
    { terminalId: "new-terminal", subscriptionId: "new", type: "output", data: payload },
  ]);

  releaseNew();
  events.length = 0;
  router.handleFrame(frame);
  expect(events).toEqual([]);
});

test("legacy listeners share a terminal slot without releasing each other", () => {
  const router = new TerminalStreamRouter();
  const received: string[] = [];
  const release = router.attach("first", "terminal", 1, () => received.push("first"));
  router.attach("second", "terminal", 1, () => received.push("second"));
  const frame = {
    opcode: TerminalStreamOpcode.Output,
    slot: 1,
    payload: new TextEncoder().encode("bytes"),
  };
  router.handleFrame(frame);
  expect(received).toEqual(["first", "second"]);
  release();
  router.handleFrame(frame);
  expect(received).toEqual(["first", "second", "second"]);
});

test("streams chunks without joining and ignores released slots during replay", () => {
  const router = new TerminalStreamRouter();
  const events: TerminalStreamEvent[] = [];
  const release = router.attach("old", "terminal", 4, (event) => events.push(event));
  const payload = new TextEncoder().encode(
    JSON.stringify({ rows: 24, cols: 80, retainedHistoryLines: 1000 }),
  );
  router.handleFrame({ opcode: TerminalStreamOpcode.ReplayBegin, slot: 4, payload });
  const data = new TextEncoder().encode("\x1b[31m界🙂");
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 4,
    payload: data.subarray(0, 7),
  });
  release();
  router.attach("new", "terminal", 5, (event) => events.push(event));
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 4,
    payload: data.subarray(7),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 4,
    payload: new Uint8Array(),
  });
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({
    subscriptionId: "old",
    type: "replay",
    replay: { type: "data", data: data.subarray(0, 7) },
  });
  router.handleFrame({ opcode: TerminalStreamOpcode.ReplayBegin, slot: 5, payload });
  router.handleFrame({ opcode: TerminalStreamOpcode.ReplayData, slot: 5, payload: data });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 5,
    payload: new Uint8Array(),
  });
  expect(events.slice(2).map((event) => event.subscriptionId)).toEqual(["new", "new", "new"]);
});

test("an oversized ReplayBegin suppresses its whole replay, then a sane one recovers", () => {
  const router = new TerminalStreamRouter();
  const events: TerminalStreamEvent[] = [];
  router.attach("subscription-1", "term-1", 4, (event) => events.push(event));

  // One extreme frame (the cap boundary itself is pinned in the protocol
  // suite). Its data/end chunks must be dropped with the begin: consumers
  // reset on begin, so forwarding them would write restored text over
  // existing terminal state without a reset.
  const extreme = { rows: 1_000_000_000, cols: 80, retainedHistoryLines: 0 };
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayBegin,
    slot: 4,
    payload: new TextEncoder().encode(JSON.stringify(extreme)),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 4,
    payload: new TextEncoder().encode("restored screen"),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 4,
    payload: new Uint8Array(),
  });
  expect(events).toEqual([]);

  const sane = { rows: 24, cols: 80, retainedHistoryLines: 1000 };
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayBegin,
    slot: 4,
    payload: new TextEncoder().encode(JSON.stringify(sane)),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 4,
    payload: new TextEncoder().encode("restored screen"),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 4,
    payload: new Uint8Array(),
  });
  expect(events.map((event) => (event.type === "replay" ? event.replay.type : event.type))).toEqual(
    ["begin", "data", "end"],
  );
  expect(events[0]).toMatchObject({ replay: { type: "begin", ...sane } });
});

test("suppression survives releasing one of two listeners sharing a slot", () => {
  const router = new TerminalStreamRouter();
  const a: TerminalStreamEvent[] = [];
  const b: TerminalStreamEvent[] = [];
  const releaseA = router.attach("subscription-a", "term-1", 1, (event) => a.push(event));
  router.attach("subscription-b", "term-1", 1, (event) => b.push(event));

  const extreme = { rows: 1_000_000_000, cols: 80, retainedHistoryLines: 0 };
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayBegin,
    slot: 1,
    payload: new TextEncoder().encode(JSON.stringify(extreme)),
  });
  expect(a).toEqual([]);
  expect(b).toEqual([]);

  releaseA();
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 1,
    payload: new TextEncoder().encode("restored screen"),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 1,
    payload: new Uint8Array(),
  });
  expect(b).toEqual([]);

  const sane = { rows: 24, cols: 80, retainedHistoryLines: 1000 };
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayBegin,
    slot: 1,
    payload: new TextEncoder().encode(JSON.stringify(sane)),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 1,
    payload: new TextEncoder().encode("restored screen"),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 1,
    payload: new Uint8Array(),
  });
  expect(b.map((event) => (event.type === "replay" ? event.replay.type : event.type))).toEqual([
    "begin",
    "data",
    "end",
  ]);
});

test("a ReplayBegin with malformed JSON suppresses its whole replay, then a sane one recovers", () => {
  const router = new TerminalStreamRouter();
  const events: TerminalStreamEvent[] = [];
  router.attach("subscription-1", "term-1", 1, (event) => events.push(event));

  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayBegin,
    slot: 1,
    payload: new TextEncoder().encode('{"rows":24,"cols":'),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 1,
    payload: new TextEncoder().encode("restored screen"),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 1,
    payload: new Uint8Array(),
  });
  expect(events).toEqual([]);

  const sane = { rows: 24, cols: 80, retainedHistoryLines: 1000 };
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayBegin,
    slot: 1,
    payload: new TextEncoder().encode(JSON.stringify(sane)),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayData,
    slot: 1,
    payload: new TextEncoder().encode("restored screen"),
  });
  router.handleFrame({
    opcode: TerminalStreamOpcode.ReplayEnd,
    slot: 1,
    payload: new Uint8Array(),
  });
  expect(events.map((event) => (event.type === "replay" ? event.replay.type : event.type))).toEqual(
    ["begin", "data", "end"],
  );
  expect(events[0]).toMatchObject({ replay: { type: "begin", ...sane } });
});
