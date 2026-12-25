import { getUserMessageText, type PiCapturedUserMessageEntry } from "./history-mapper.js";
import type { PiAgentMessage } from "./rpc-types.js";

export interface PiTranscript {
  messages: PiAgentMessage[];
  userEntries: PiCapturedUserMessageEntry[];
}

interface PiRecord {
  type: string;
  id?: string;
  parentId?: string | null;
  message?: unknown;
  [key: string]: unknown;
}

interface PiTreeRecord extends PiRecord {
  id: string;
  parentId: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRecord(raw: unknown): PiRecord {
  if (!isPlainObject(raw)) throw new Error("Invalid Pi transcript record");
  if (typeof raw.type !== "string") throw new Error("Invalid Pi transcript record");
  if (raw.id !== undefined && typeof raw.id !== "string") {
    throw new Error("Invalid Pi transcript record");
  }
  if (raw.parentId !== undefined && raw.parentId !== null && typeof raw.parentId !== "string") {
    throw new Error("Invalid Pi transcript record");
  }
  return raw as PiRecord;
}

function isTextBlock(value: unknown): boolean {
  return isPlainObject(value) && value.type === "text" && typeof value.text === "string";
}

function isUserContent(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const block = value[i];
    if (!isPlainObject(block)) return false;
    const type = block.type;
    if (type === "text") {
      if (typeof block.text !== "string") return false;
    } else if (type === "image") {
      if (typeof block.data !== "string" || typeof block.mimeType !== "string") return false;
    } else {
      return false;
    }
  }
  return true;
}

function isAssistantContent(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const block = value[i];
    if (!isPlainObject(block)) return false;
    const type = block.type;
    if (type === "text") {
      if (typeof block.text !== "string") return false;
    } else if (type === "thinking") {
      if (typeof block.thinking !== "string") return false;
    } else if (type === "toolCall") {
      if (
        typeof block.id !== "string" ||
        typeof block.name !== "string" ||
        block.arguments === undefined
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isToolResultMessage(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.toolCallId === "string" &&
    typeof raw.toolName === "string" &&
    raw.content !== undefined &&
    (raw.isError === undefined || typeof raw.isError === "boolean")
  );
}

function isCustomMessage(raw: Record<string, unknown>): boolean {
  return (
    isUserContent(raw.content) &&
    (raw.customType === undefined || typeof raw.customType === "string") &&
    (raw.display === undefined || typeof raw.display === "boolean")
  );
}

function isBashExecutionMessage(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.command === "string" &&
    (raw.output === undefined || typeof raw.output === "string") &&
    (raw.exitCode === undefined || raw.exitCode === null || typeof raw.exitCode === "number") &&
    (raw.cancelled === undefined || typeof raw.cancelled === "boolean") &&
    typeof raw.timestamp === "number"
  );
}

function isSystemContent(content: unknown): boolean {
  if (content === undefined || content === null || typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  for (let i = 0; i < content.length; i++) {
    if (!isTextBlock(content[i])) return false;
  }
  return true;
}

function parseMessage(raw: unknown): PiAgentMessage | null {
  if (!isPlainObject(raw)) throw new Error("Invalid Pi transcript message");
  switch (raw.role) {
    case "user":
      if (!isUserContent(raw.content)) throw new Error("Invalid Pi transcript user message");
      return raw as PiAgentMessage;
    case "assistant":
      if (!isAssistantContent(raw.content)) {
        throw new Error("Invalid Pi transcript assistant message");
      }
      return raw as PiAgentMessage;
    case "toolResult":
      if (!isToolResultMessage(raw)) throw new Error("Invalid Pi transcript toolResult message");
      return raw as PiAgentMessage;
    case "custom":
      if (!isCustomMessage(raw)) throw new Error("Invalid Pi transcript custom message");
      return raw as PiAgentMessage;
    case "bashExecution":
      if (!isBashExecutionMessage(raw)) {
        throw new Error("Invalid Pi transcript bashExecution message");
      }
      return raw as PiAgentMessage;
    case "system":
      if (!isSystemContent(raw.content)) throw new Error("Invalid Pi transcript system message");
      // Native context messages have no display mapping in get_messages replay.
      return null;
    case "branchSummary":
    case "compactionSummary":
      if (typeof raw.summary !== "string") {
        throw new Error("Invalid Pi transcript summary message");
      }
      // Native context messages have no display mapping in get_messages replay.
      return null;
    default:
      throw new Error("Invalid Pi transcript message role");
  }
}

function appendMessageEntry(entry: PiRecord, result: PiTranscript): void {
  let candidate: unknown;
  if (entry.type === "custom_message") {
    entry.role = "custom";
    candidate = entry;
  } else {
    candidate = entry.message;
  }
  const parsed = parseMessage(candidate);
  if (parsed === null) return;
  result.messages.push(parsed);
  if (parsed.role === "user" && entry.id) {
    result.userEntries.push({
      id: entry.id,
      text: getUserMessageText(parsed.content),
    });
  }
}

function readLegacyTranscript(contents: string, startPos: number): PiTranscript {
  const result: PiTranscript = { messages: [], userEntries: [] };
  const len = contents.length;
  let pos = startPos;
  while (pos < len) {
    let nl = contents.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const start = pos;
    pos = nl + 1;
    if (start === nl) continue;
    const line = contents.slice(start, nl);
    if (contents.charCodeAt(start) !== 123 && line.trim().length === 0) continue;
    const row = parseRecord(JSON.parse(line));
    if (row.type === "message" || row.type === "custom_message") {
      appendMessageEntry(row, result);
    }
  }
  return result;
}

function collectActiveBranch(
  byId: Map<string, PiTreeRecord | null>,
  tip: PiTreeRecord | undefined,
): PiTreeRecord[] {
  const branch: PiTreeRecord[] = [];
  let entry: PiTreeRecord | undefined = tip;
  while (entry) {
    byId.set(entry.id, null);
    if (entry.type === "message" || entry.type === "custom_message") {
      branch.push(entry);
    }
    if (entry.parentId === null) break;
    const parent = byId.get(entry.parentId);
    if (parent === null) throw new Error("Cycle in Pi transcript ancestry");
    if (parent === undefined) throw new Error("Missing Pi transcript ancestor");
    entry = parent;
  }
  return branch;
}

function readTreeTranscript(contents: string, startPos: number): PiTranscript {
  const byId = new Map<string, PiTreeRecord | null>();
  let tip: PiTreeRecord | undefined;
  let prevWasIdlessTitle = false;
  const len = contents.length;
  let pos = startPos;

  while (pos < len) {
    let nl = contents.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const start = pos;
    pos = nl + 1;
    if (start === nl) continue;
    const line = contents.slice(start, nl);
    if (contents.charCodeAt(start) !== 123 && line.trim().length === 0) continue;
    const row = parseRecord(JSON.parse(line));
    const id = row.id;
    // An automatic title without an ID has no position in the message tree.
    if (!id && row.type === "session_info") {
      prevWasIdlessTitle = true;
      continue;
    }
    const parentId = row.parentId;
    if (
      !id ||
      byId.has(id) ||
      (parentId === undefined && row.type !== "model_change" && !prevWasIdlessTitle)
    ) {
      throw new Error("Invalid Pi transcript tree entry");
    }
    prevWasIdlessTitle = false;
    // After an ID-less title, Pi can append the next entry as a new root.
    if (parentId === undefined) row.parentId = null;
    tip = row as PiTreeRecord;
    byId.set(id, tip);
  }

  const branch = collectActiveBranch(byId, tip);
  const result: PiTranscript = { messages: [], userEntries: [] };
  for (let i = branch.length - 1; i >= 0; i--) {
    appendMessageEntry(branch[i]!, result);
  }
  return result;
}

/** Select the persisted active ancestry, retaining structural links across compaction. */
export function readPiTranscript(contents: string): PiTranscript {
  const len = contents.length;
  let pos = 0;

  let header: PiRecord | undefined;
  while (pos < len) {
    let nl = contents.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const start = pos;
    pos = nl + 1;
    if (start === nl) continue;
    const line = contents.slice(start, nl);
    if (contents.charCodeAt(start) !== 123 && line.trim().length === 0) continue;
    header = parseRecord(JSON.parse(line));
    break;
  }

  if (header?.type !== "session") {
    throw new Error("Pi transcript is missing its session header");
  }

  return header.version === 1
    ? readLegacyTranscript(contents, pos)
    : readTreeTranscript(contents, pos);
}
