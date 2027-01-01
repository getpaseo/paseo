import type { AgentProcessProtocol } from "./agent-process-host.js";

/**
 * Request ids each daemon may use on one process. Each daemon that takes the process over starts
 * after the ids of the one before, so an answer meant for an earlier daemon is recognizable.
 */
export const REQUEST_IDS_PER_DAEMON = 1_000_000;

interface JsonRpcFrame {
  id?: unknown;
  method?: unknown;
}

function readFrame(line: string): JsonRpcFrame | null {
  // A replay is parsed again by the adapter; most of its lines are notifications without an id.
  if (!line.includes('"id"')) return null;
  try {
    const frame: unknown = JSON.parse(line);
    return typeof frame === "object" && frame !== null ? frame : null;
  } catch {
    return null;
  }
}

/** Ids may be numbers or strings, and `1` is not `"1"`. */
function requestKey(id: unknown): string | null {
  return typeof id === "string" || typeof id === "number" ? JSON.stringify(id) : null;
}

export const jsonRpcProcessProtocol: AgentProcessProtocol = {
  askedRequest: (line) => {
    const frame = readFrame(line);
    return frame?.method === undefined ? null : requestKey(frame.id);
  },
  answeredRequest: (line) => {
    const frame = readFrame(line);
    return frame && frame.method === undefined ? requestKey(frame.id) : null;
  },
};
