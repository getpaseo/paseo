import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  OUTPUT_OFFSET_KEY,
  REPLAY_END_TYPE,
  type AgentProcessProtocol,
} from "../../agent-process/agent-process-host.js";

function toObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readControlFrame(line: string, type: string): Record<string, unknown> | null {
  // Parsing every line of a replay again would double its cost; control frames are rare.
  if (!line.includes(`"${type}"`)) return null;
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return null;
  }
  const record = toObjectRecord(frame);
  return record?.type === type ? record : null;
}

function readId(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Claude Code asks for permissions, hook results and in-process MCP calls as control requests. */
export const claudeProcessProtocol: AgentProcessProtocol = {
  askedRequest: (line) => readId(readControlFrame(line, "control_request")?.request_id),
  answeredRequest: (line) =>
    readId(toObjectRecord(readControlFrame(line, "control_response")?.response)?.request_id),
};

export function isReplayEnd(message: SDKMessage): boolean {
  return (message.type as string) === REPLAY_END_TYPE;
}

/** The output offset just after the line `message` came from. The SDK passes the key through. */
export function readOutputOffset(message: SDKMessage): number | null {
  const offset = (message as Record<string, unknown>)[OUTPUT_OFFSET_KEY];
  return typeof offset === "number" ? offset : null;
}
