import { expect, test } from "vitest";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { InterruptedOutputGate } from "./interrupted-output-gate.js";

const provider = "claude";
const says = (text: string): AgentStreamEvent => ({
  type: "timeline",
  provider,
  item: { type: "assistant_message", text },
});
const child = (id: string, status?: "running" | "completed"): AgentStreamEvent => ({
  type: "provider_subagent",
  provider,
  event: { type: "upsert", id, ...(status ? { status } : { title: "renamed" }) },
});
const started = { type: "turn_started", provider, turnId: "turn" } as const;

test("without a takeover every event passes", () => {
  const gate = new InterruptedOutputGate();
  expect(gate.admit(says("hello"))).toBe(true);
  expect(gate.release()).toEqual([]);
});

test("the first subscriber gets the turn, what still runs in it, and only the new output", () => {
  const gate = new InterruptedOutputGate();
  gate.startReplay();
  const replayed = [
    says("recorded before the crash"),
    child("finished", "running"),
    child("finished", "completed"),
    child("running", "running"),
    child("running"),
  ];
  expect(replayed.map((event) => gate.admit(event))).toEqual(replayed.map(() => false));

  gate.endReplay(started);
  expect(gate.admit(says("said without a daemon"))).toBe(false);

  expect(gate.release()).toEqual([
    started,
    child("running", "running"),
    child("running"),
    says("said without a daemon"),
  ]);
  expect(gate.admit(says("live"))).toBe(true);
  expect(gate.release()).toEqual([]);
});
