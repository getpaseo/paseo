import { readFileSync } from "node:fs";
import pino from "pino";
import { expect, onTestFinished } from "vitest";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { PiRpcAgentClient } from "../agent.js";
import { streamPiHistory } from "../history-mapper.js";
import type { PiAgentMessage, PiAgentSessionEvent } from "../rpc-types.js";
import { FakePi } from "./fake-pi.js";

/** One Pi session recorded twice: the RPC events it streamed and the messages it saved. */
export interface PiCapture {
  provenance: {
    package: string;
    version: string;
    sourceCommit: string;
    piVersion: string;
    captureDate: string;
  };
  events: PiAgentSessionEvent[];
  messages: PiAgentMessage[];
}

export function readPiCapture(
  path: URL,
  replaceSessionFile?: { from: string; to: string },
): PiCapture {
  let source = readFileSync(path, "utf8");
  if (replaceSessionFile)
    source = source.replaceAll(
      replaceSessionFile.from,
      JSON.stringify(replaceSessionFile.to).slice(1, -1),
    );
  const capture = JSON.parse(source) as PiCapture;
  expect(capture.provenance).toEqual(
    expect.objectContaining({
      package: expect.any(String),
      version: expect.any(String),
      sourceCommit: expect.any(String),
      piVersion: expect.any(String),
      captureDate: expect.any(String),
    }),
  );
  return capture;
}

/**
 * Plays the events through a live session as one turn and resolves when the turn completes. The
 * session stays open until the test finishes, and the returned list keeps receiving what it
 * reports after the turn, such as a child's history.
 */
export async function playPiEvents(
  events: readonly PiAgentSessionEvent[],
): Promise<AgentStreamEvent[]> {
  const pi = new FakePi();
  const client = new PiRpcAgentClient({ logger: pino({ level: "silent" }), runtime: pi });
  const session = await client.createSession({ provider: "pi", cwd: "/tmp/paseo-pi-capture" });
  onTestFinished(() => session.close());
  const live: AgentStreamEvent[] = [];
  const completed = new Promise<void>((resolve) => {
    session.subscribe((event) => {
      live.push(event);
      if (event.type === "turn_completed") resolve();
    });
  });
  await session.startTurn("Play the capture");
  for (const event of events) pi.latestSession().emit(event);
  pi.latestSession().finishTurn();
  await completed;
  return live;
}

/** Maps the saved messages as an import does. */
export async function replayPiMessages(messages: PiAgentMessage[]): Promise<AgentStreamEvent[]> {
  const replay: AgentStreamEvent[] = [];
  for await (const event of streamPiHistory("pi", messages)) replay.push(event);
  return replay;
}
