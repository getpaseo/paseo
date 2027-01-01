import { renderPromptAttachmentAsText } from "../prompt-attachments.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type {
  AgentPromptContentBlock,
  AgentPromptInput,
  AgentTimelineItem,
} from "../agent-sdk-types.js";
import type { DeliveryKeys } from "../timeline/index.js";

const agentIdSchema = z.string().min(1);
const changeRequestSourceSchema = z.object({
  kind: z.literal("change-request-update"),
  url: z.url({ protocol: /^https?$/ }),
});
const agentMessageSourceSchema = z.object({
  kind: z.literal("agent-message"),
  agentId: agentIdSchema,
  serverId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
});
const agentNotificationSourceSchema = z.object({
  kind: z.literal("agent-notification"),
  agentId: agentIdSchema,
  serverId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  event: z.enum(["finished", "errored", "permission-required", "closed"]),
});
/** Senders a delivery names. A schedule fire is marked by the schedule module alone. */
export const agentPromptSourceSchema = z.discriminatedUnion("kind", [
  changeRequestSourceSchema,
  agentMessageSourceSchema,
  agentNotificationSourceSchema,
]);
export type AgentPromptSource = z.infer<typeof agentPromptSourceSchema>;
type MarkedSource = AgentPromptSource | { kind: "schedule" };
type AgentNotificationEvent = z.infer<typeof agentNotificationSourceSchema>["event"];

interface AgentMessage {
  id: string;
  /** Null for a person's prompt that needs a marker to keep its own row. */
  source: MarkedSource | null;
  text: string;
}

/** Each notification is its own tool; clients render it from the name and plain-text detail. */
const NOTIFICATION_TOOL_NAMES: Record<AgentNotificationEvent, string> = {
  finished: "agent_finished",
  errored: "agent_errored",
  "permission-required": "agent_needs_permission",
  closed: "agent_closed",
};

/**
 * A marker follows the text it describes, so the prompt's first character stays the sender's
 * (a provider reads slash commands there) and the text needs no escaping. `length` bounds the
 * text, so marker syntax inside a body can never split it.
 */
const MARKER_START = "\n\n<paseo-message ";
/** A person's prompt containing this syntax gets its own marker so it replays as their text. */
const RESERVED_SYNTAX = /<paseo-(?:message|system)\b/;
const HTTP_URL_PREFIX = /^https?:\/\//i;

interface ParsedAttributes {
  kind?: string;
  messageId?: string;
  sourceAgentId?: string;
  sourceServerId?: string;
  sourceAgentTitle?: string;
  event?: string;
  sourceUrl?: string;
  length?: string;
  version?: string;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

function unescapeXml(value: string): string | null {
  if (value.indexOf("<") !== -1 || value.indexOf(">") !== -1) return null;
  let amp = value.indexOf("&");
  if (amp === -1) return value;

  let result = value.slice(0, amp);
  let cursor = amp;
  while (amp !== -1) {
    if (amp > cursor) result += value.slice(cursor, amp);
    if (value.startsWith("amp;", amp + 1)) {
      result += "&";
      cursor = amp + 5;
    } else if (value.startsWith("lt;", amp + 1)) {
      result += "<";
      cursor = amp + 4;
    } else if (value.startsWith("gt;", amp + 1)) {
      result += ">";
      cursor = amp + 4;
    } else if (value.startsWith("quot;", amp + 1)) {
      result += '"';
      cursor = amp + 6;
    } else if (value.startsWith("apos;", amp + 1)) {
      result += "'";
      cursor = amp + 6;
    } else {
      return null;
    }
    amp = value.indexOf("&", cursor);
  }
  if (cursor < value.length) result += value.slice(cursor);
  return result;
}

function markerAttributes(message: AgentMessage): Array<[string, string]> {
  const { source } = message;
  const attributes: Array<[string, string]> = [
    ["kind", source?.kind ?? "user-message"],
    ["message-id", message.id],
  ];
  if (source?.kind === "agent-message" || source?.kind === "agent-notification") {
    attributes.push(["source-agent-id", source.agentId]);
    if (source.serverId) attributes.push(["source-server-id", source.serverId]);
    if (source.title) attributes.push(["source-agent-title", source.title]);
  }
  if (source?.kind === "agent-notification") attributes.push(["event", source.event]);
  if (source?.kind === "change-request-update") attributes.push(["source-url", source.url]);
  attributes.push(["length", String(message.text.length)]);
  return attributes;
}

export function formatAgentMessage(message: AgentMessage): string {
  // Providers trim a user prompt when they replay history, so the body never starts with
  // whitespace; otherwise the replayed body would fall short of `length`.
  const text = message.text.trimStart();
  const attributes = markerAttributes({ ...message, text })
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join("");
  return `${text}\n\n<paseo-message${attributes}/>`;
}

function isWhitespace(code: number): boolean {
  if (code === 32) return true;
  if (code < 128) return code >= 9 && code <= 13;
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

const KNOWN_ATTRIBUTE_KEYS: Record<string, keyof ParsedAttributes> = {
  kind: "kind",
  "message-id": "messageId",
  "source-agent-id": "sourceAgentId",
  "source-server-id": "sourceServerId",
  "source-agent-title": "sourceAgentTitle",
  event: "event",
  "source-url": "sourceUrl",
  length: "length",
  version: "version",
};

function scanAttrNameEnd(raw: string, start: number, end: number): number {
  let pos = start;
  while (pos < end) {
    const code = raw.charCodeAt(pos);
    if ((code >= 97 && code <= 122) || code === 45) pos += 1;
    else break;
  }
  return pos;
}

/** Returns the index of the closing quote, or -1 if unclosed or containing `<`/`>`. */
function scanAttrValueEnd(raw: string, start: number, end: number): number {
  let pos = start;
  while (pos < end) {
    const code = raw.charCodeAt(pos);
    if (code === 34) return pos;
    if (code === 60 || code === 62) return -1;
    pos += 1;
  }
  return -1;
}

function parseAttributes(raw: string, start: number, end: number): ParsedAttributes | null {
  let pos = start;
  let count = 0;
  let unknownNames: Set<string> | undefined;
  const attrs: ParsedAttributes = {};

  while (pos < end) {
    const wsStart = pos;
    while (pos < end && isWhitespace(raw.charCodeAt(pos))) pos += 1;
    if (pos === wsStart || pos >= end) return null;

    const nameEnd = scanAttrNameEnd(raw, pos, end);
    if (nameEnd === pos || nameEnd + 1 >= end) return null;
    if (raw.charCodeAt(nameEnd) !== 61 || raw.charCodeAt(nameEnd + 1) !== 34) return null;

    const valueStart = nameEnd + 2;
    const valueEnd = scanAttrValueEnd(raw, valueStart, end);
    if (valueEnd < 0) return null;

    const rawValue = raw.slice(valueStart, valueEnd);
    const value = rawValue.indexOf("&") === -1 ? rawValue : unescapeXml(rawValue);
    if (value === null) return null;

    const name = raw.slice(pos, nameEnd);
    const knownKey = Object.hasOwn(KNOWN_ATTRIBUTE_KEYS, name)
      ? KNOWN_ATTRIBUTE_KEYS[name]
      : undefined;
    if (knownKey !== undefined) {
      if (attrs[knownKey] !== undefined) return null;
      attrs[knownKey] = value;
    } else {
      if (!unknownNames) unknownNames = new Set();
      else if (unknownNames.has(name)) return null;
      unknownNames.add(name);
    }
    pos = valueEnd + 1;
    count += 1;
  }

  return count > 0 ? attrs : null;
}

function parseNonNegativeInt(value: string): number {
  const len = value.length;
  if (len === 0) return -1;
  let result = 0;
  for (let i = 0; i < len; i += 1) {
    const digit = value.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return -1;
    result = result * 10 + digit;
  }
  return result;
}

function validateHttpUrl(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!HTTP_URL_PREFIX.test(trimmed)) return null;
  return URL.canParse(trimmed) ? trimmed : null;
}

function isAgentNotificationEvent(value: string | undefined): value is AgentNotificationEvent {
  return (
    value === "finished" ||
    value === "errored" ||
    value === "permission-required" ||
    value === "closed"
  );
}

function toAgentSource(
  attributes: ParsedAttributes,
  kind: "agent-message" | "agent-notification",
): Extract<MarkedSource, { kind: "agent-message" | "agent-notification" }> | null {
  const agentId = attributes.sourceAgentId;
  if (!agentId) return null;
  const serverId = attributes.sourceServerId;
  if (serverId !== undefined && serverId.length === 0) return null;
  const title = attributes.sourceAgentTitle;
  if (title !== undefined && title.length === 0) return null;

  if (kind === "agent-message") {
    const source: Extract<MarkedSource, { kind: "agent-message" }> = {
      kind: "agent-message",
      agentId,
    };
    if (serverId !== undefined) source.serverId = serverId;
    if (title !== undefined) source.title = title;
    return source;
  }

  const event = attributes.event;
  if (!isAgentNotificationEvent(event)) return null;
  const source: Extract<MarkedSource, { kind: "agent-notification" }> = {
    kind: "agent-notification",
    agentId,
    event,
  };
  if (serverId !== undefined) source.serverId = serverId;
  if (title !== undefined) source.title = title;
  return source;
}

function toMessage(attributes: ParsedAttributes, text: string): AgentMessage | null {
  const id = attributes.messageId;
  if (!id) return null;

  switch (attributes.kind) {
    case "user-message":
      if (attributes.sourceAgentId !== undefined || attributes.event !== undefined) return null;
      return { id, source: null, text };

    case "schedule":
      return { id, source: { kind: "schedule" }, text };

    case "change-request-update": {
      const url = validateHttpUrl(attributes.sourceUrl);
      if (url === null) return null;
      return { id, source: { kind: "change-request-update", url }, text };
    }

    case "agent-message":
    case "agent-notification": {
      const source = toAgentSource(attributes, attributes.kind);
      return source ? { id, source, text } : null;
    }

    default:
      return null;
  }
}

function trimTrailingNewlines(text: string, end: number): number {
  let cursor = end;
  while (cursor > 0 && text.charCodeAt(cursor - 1) === 10) cursor -= 1;
  return cursor;
}

/** Reads markers from the end; each one claims the `length` characters before it. */
function parseMarkedMessages(text: string): AgentMessage[] | null {
  let end = trimTrailingNewlines(text, text.length);
  if (end === 0) return null;

  const messages: AgentMessage[] = [];
  while (end > 0) {
    const searchFrom = end - MARKER_START.length;
    if (searchFrom < 0) return null;
    const markerStart = text.lastIndexOf(MARKER_START, searchFrom);
    if (markerStart < 0) return null;
    if (text.charCodeAt(end - 2) !== 47 || text.charCodeAt(end - 1) !== 62) return null;
    const attrStart = markerStart + MARKER_START.length - 1;
    const attrEnd = end - 2;
    const attributes = attrStart < attrEnd ? parseAttributes(text, attrStart, attrEnd) : null;
    const bodyLength =
      attributes?.length !== undefined ? parseNonNegativeInt(attributes.length) : -1;
    const bodyStart = bodyLength >= 0 ? markerStart - bodyLength : -1;
    if (!attributes || bodyStart < 0) return null;
    const message = toMessage(attributes, text.slice(bodyStart, markerStart));
    if (!message) return null;
    messages.push(message);
    if (bodyStart === 0) {
      end = 0;
    } else {
      // Providers replay the joined text blocks of a batch with one or two newlines between them.
      end = trimTrailingNewlines(text, bodyStart);
      if (end === bodyStart) return null;
    }
  }
  if (messages.length > 1) messages.reverse();
  return messages.length ? messages : null;
}

// COMPAT(leadingPaseoSystemEnvelope): added in v0.18.1, remove after 2027-11-28. Provider
// transcripts written before trailing markers open with a <paseo-system> envelope.
const LEGACY_ENVELOPE = /^<paseo-system((?:\s+[a-z-]+="[^"<>]*")+)>\n([\s\S]*)\n<\/paseo-system>$/;
const LEGACY_SCHEDULE_ENVELOPE = /^<paseo-system>\n([\s\S]*)\n<\/paseo-system>$/;

function parseLegacyEnvelope(text: string): AgentMessage | null {
  const envelope = LEGACY_ENVELOPE.exec(text);
  const attributes = envelope ? parseAttributes(envelope[1], 0, envelope[1].length) : null;
  if (!envelope || !attributes || attributes.version !== "1") return null;
  const body = unescapeXml(envelope[2]);
  if (body === null) return null;
  // #10864 sent a child's interim "ended its turn" notice with the neutral "message" event,
  // which clients showed as a message from the child.
  if (attributes.kind === "agent-notification" && attributes.event === "message")
    attributes.kind = "agent-message";
  return toMessage(attributes, body);
}

function parseLegacyEnvelopes(text: string): AgentMessage[] | null {
  const schedule = LEGACY_SCHEDULE_ENVELOPE.exec(text);
  if (schedule) {
    // Schedule bodies include the run ID, keeping identity stable across replay.
    const id = createHash("sha256").update(text).digest("hex");
    return [{ id, source: { kind: "schedule" }, text: schedule[1] }];
  }
  // Bodies are XML escaped, so a literal closing tag unambiguously ends an entry.
  const messages = text
    .split(/(?<=<\/paseo-system>)\n+(?=<paseo-system )/)
    .map(parseLegacyEnvelope);
  return messages.every((message) => message !== null) ? messages : null;
}

/** Accept only text made entirely of marked messages; prose around them stays user text. */
export function parseAgentMessages(text: string): AgentMessage[] | null {
  return parseMarkedMessages(text) ?? parseLegacyEnvelopes(text);
}

/**
 * When the prompt carries only `agent-notification` entries (no user text, agent messages, or
 * other work), returns the deduplicated set of source agent IDs. Returns `null` when the prompt
 * carries any non-notification work.
 */
export function getNotificationOnlySourceAgentIds(prompt: AgentPromptInput): Set<string> | null {
  let text: string;
  if (typeof prompt === "string") {
    text = prompt;
  } else {
    if (!Array.isArray(prompt)) return null;
    const parts: string[] = [];
    for (const block of prompt) {
      if (block.type !== "text" || "mimeType" in block) return null;
      parts.push(block.text);
    }
    text = parts.join("\n");
  }
  const messages = parseAgentMessages(text);
  if (!messages || messages.length === 0) return null;
  const sources = new Set<string>();
  for (const message of messages) {
    if (message.source?.kind !== "agent-notification") return null;
    sources.add(message.source.agentId);
  }
  return sources;
}

/** True when the prompt carries only finish/status notifications and no other user or agent message. */
export function isNotificationOnlyPrompt(prompt: AgentPromptInput): boolean {
  return getNotificationOnlySourceAgentIds(prompt) !== null;
}

export function parseAgentMessage(text: string): AgentMessage | null {
  const messages = parseAgentMessages(text);
  return messages?.length === 1 ? messages[0]! : null;
}

function renderMessageText(block: AgentPromptContentBlock): string[] {
  if (block.type === "image") return [];
  if (block.type === "text") return [block.text];
  return [renderPromptAttachmentAsText(block)];
}

export function prepareAgentMessage(
  prompt: AgentPromptInput,
  source?: AgentPromptSource,
  id?: string,
): { prompt: AgentPromptInput; messageId?: string } {
  if (!source) {
    const submittedText =
      typeof prompt === "string"
        ? prompt
        : prompt
            .flatMap((block) =>
              block.type === "text" && !("mimeType" in block) ? [block.text] : [],
            )
            .join("\n");
    // Mark reserved syntax only when it arrived through the human send path. This provenance
    // must survive provider history, not only the accepted local row.
    if (!RESERVED_SYNTAX.test(submittedText)) return { prompt, messageId: id };
  }
  return envelopeMessage(prompt, source ?? null, id);
}

export interface AuthoredMessage {
  prompt: AgentPromptInput;
  messageId?: string;
  authorsByMessageId: ReadonlyMap<string, UserMessageAuthor>;
}

/**
 * {@link prepareAgentMessage} for a prompt that may come from a person. A person's prompt is
 * recorded under an id of its own, so the author has a timeline row to stay on.
 */
export function prepareAuthoredMessage(input: {
  prompt: AgentPromptInput;
  source?: AgentPromptSource;
  id?: string;
  author?: UserMessageAuthor;
}): AuthoredMessage {
  const prepared = prepareAgentMessage(input.prompt, input.source, input.id);
  const messageId = prepared.messageId ?? (input.author ? randomUUID() : undefined);
  return {
    prompt: prepared.prompt,
    messageId,
    authorsByMessageId:
      input.author && messageId ? new Map([[messageId, input.author]]) : new Map(),
  };
}

/**
 * Mark a prompt unconditionally. A person's prompt (`source` null) needs a marker only when it
 * contains marker syntax or shares a provider prompt with agent messages.
 */
export function envelopeMessage(
  prompt: AgentPromptInput,
  source: AgentPromptSource | null,
  id?: string,
): { prompt: AgentPromptInput; messageId: string } {
  const messageId = id ?? randomUUID();
  const text = typeof prompt === "string" ? prompt : prompt.flatMap(renderMessageText).join("\n\n");
  // Render textual attachments before marking, so provider replay still contains one
  // complete marked message instead of one followed by provider-rendered context.
  const marked = formatAgentMessage({ id: messageId, source, text });
  return {
    messageId,
    prompt:
      typeof prompt === "string"
        ? marked
        : [{ type: "text", text: marked }, ...prompt.filter((block) => block.type === "image")],
  };
}

/** The same projection owns provider echoes, acceptance, import, and replay. */
export function projectAgentMessages(item: AgentTimelineItem): AgentTimelineItem[] {
  if (item.type !== "user_message") return [item];
  const messages = parseAgentMessages(item.text);
  if (!messages) return [item];
  return messages.map((message) => projectAgentMessage(item, message));
}

/**
 * Tool-call id prefixes of delivered messages. The projection below writes them and crash
 * recovery looks them up.
 */
const DELIVERY_CALL_PREFIX = {
  agentMessage: "paseo-agent-message:",
  changeRequest: "paseo-change-request:",
} as const;
const DELIVERY_CALL_PREFIXES = Object.values(DELIVERY_CALL_PREFIX);

/** What a history could have recorded these messages under. */
export function deliveryKeys(messageIds: readonly string[]): DeliveryKeys {
  return {
    messageIds,
    callIds: messageIds.flatMap((id) => DELIVERY_CALL_PREFIXES.map((prefix) => `${prefix}${id}`)),
  };
}

/** The delivery ids a timeline item stands for, as the projection below names them. */
export function projectedMessageIds(item: AgentTimelineItem): string[] {
  if (item.type === "user_message")
    return [item.clientMessageId, item.messageId].filter((id) => id !== undefined);
  if (item.type !== "tool_call") return [];
  return DELIVERY_CALL_PREFIXES.filter((prefix) => item.callId.startsWith(prefix)).map((prefix) =>
    item.callId.slice(prefix.length),
  );
}

/**
 * The daemon decides how each delivered message reads: a person's text and peer messages are
 * messages, and everything the daemon reports is a completed plain-text tool call.
 */
function projectAgentMessage(
  item: Extract<AgentTimelineItem, { type: "user_message" }>,
  message: AgentMessage,
): AgentTimelineItem {
  const { source } = message;
  if (!source) {
    return { ...item, text: message.text, clientMessageId: message.id };
  }
  switch (source.kind) {
    case "schedule":
      return {
        type: "tool_call",
        callId: `paseo-system:${message.id}`,
        name: "heartbeat",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: message.text, icon: "sparkles" },
      };
    case "change-request-update":
      return {
        type: "tool_call",
        callId: `${DELIVERY_CALL_PREFIX.changeRequest}${message.id}`,
        name: "change_request_update",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: source.url, text: message.text },
      };
    case "agent-notification":
      return {
        type: "tool_call",
        callId: `${DELIVERY_CALL_PREFIX.agentMessage}${message.id}`,
        name: NOTIFICATION_TOOL_NAMES[source.event],
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          label: source.title ?? source.agentId,
          text: message.text,
          icon: "bot",
        },
      };
    case "agent-message":
      return {
        type: "tool_call",
        callId: `${DELIVERY_CALL_PREFIX.agentMessage}${message.id}`,
        // The wire has no sender on a user message, so clients render this as a "Sent by"
        // bubble. Older clients that predate the bubble expand the plain-text body.
        agentMessage: {
          event: "message",
          sender: {
            id: source.agentId,
            ...(source.serverId ? { serverId: source.serverId } : {}),
            ...(source.title ? { title: source.title } : {}),
          },
          text: message.text,
        },
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: message.text, icon: "bot" },
      };
  }
}

/** Mark a schedule fire so the receiving agent reads it as daemon context, not a user turn. */
export function formatSystemNotificationPrompt(body: string): string {
  return formatAgentMessage({ id: randomUUID(), source: { kind: "schedule" }, text: body });
}
