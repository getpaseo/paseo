import type { AnyMessage } from "@agentclientprotocol/sdk";
import { expect, test } from "vitest";
import type { AgentProcessHost } from "../../agent-process/agent-process-host.js";
import {
  AcpProcessWire,
  EARLIER_PROMPT_RESPONSE_METHOD,
  REPLAY_END_METHOD,
  type AcpSessionState,
} from "./process-wire.js";

const SESSION: AcpSessionState = {
  sessionId: "session",
  agentCapabilities: null,
  modes: null,
  models: null,
  configOptions: [],
  mode: null,
  model: null,
  thinkingOptionId: null,
  title: null,
  commands: [],
};

/** Holds the notes of one process, as its files do. */
class NotesOnlyHost {
  notes: Record<string, unknown> = {};
  interrupted: { turnId: string; turnFrom: number; notes: Record<string, unknown> } | null = null;

  note(notes: Record<string, unknown>): void {
    this.notes = { ...this.notes, ...notes };
  }

  crash(): void {
    this.interrupted = { turnId: "turn", turnFrom: 0, notes: { ...this.notes } };
  }
}

function openWire(host: NotesOnlyHost): AcpProcessWire {
  const wire = new AcpProcessWire({
    host: host as unknown as AgentProcessHost,
    onDispatched: () => {},
  });
  wire.opened();
  return wire;
}

const request = (id: number, method: string) =>
  ({ jsonrpc: "2.0", id, method, params: {} }) as AnyMessage;
const response = (id: unknown) => ({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
const idOf = (message: AnyMessage) => (message as { id: number }).id;

test("the reply to a prompt an earlier daemon sent ends that turn, whatever its age", () => {
  const host = new NotesOnlyHost();
  const first = openWire(host);
  first.saveSession(SESSION);
  const stale = idOf(first.outgoing(request(0, "initialize")));
  const prompt = idOf(first.outgoing(request(1, "session/prompt")));
  host.crash();
  openWire(host);
  host.crash();

  const third = openWire(host);
  expect(third.interruptedSession).toEqual(SESSION);
  expect(third.incoming(response(stale) as AnyMessage)).toBeUndefined();
  expect(third.incoming(response(prompt) as AnyMessage)).toMatchObject({
    method: EARLIER_PROMPT_RESPONSE_METHOD,
    params: { result: { stopReason: "end_turn" } },
  });
});

test("requests of a later daemon never reuse an id the process has seen", () => {
  const host = new NotesOnlyHost();
  const first = openWire(host);
  first.saveSession(SESSION);
  const earlier = idOf(first.outgoing(request(1, "session/prompt")));
  host.crash();

  const next = openWire(host);
  const sent = idOf(next.outgoing(request(1, "session/prompt")));
  expect(sent).not.toBe(earlier);
  expect(next.incoming(response(sent) as AnyMessage)).toMatchObject({ id: 1 });
});

test("the end of the replay reaches the connection in order", () => {
  const wire = openWire(new NotesOnlyHost());
  expect(wire.incoming({ type: "paseo_replay_end" } as unknown as AnyMessage)).toMatchObject({
    method: REPLAY_END_METHOD,
  });
});
