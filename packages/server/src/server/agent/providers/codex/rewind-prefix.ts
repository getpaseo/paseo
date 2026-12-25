import { open } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import {
  readPaginatedHistory,
  type CodexHistoryRow,
  type CodexThreadHistoryClient,
} from "./thread-history.js";

// Injected items live in the model context but have no thread/items/list rows.
// Keep pointers into the immutable source turns, never raw model data in a Paseo handle.
const Prefix = z.object({
  threadId: z.string(),
  turnId: z.string(),
  beforeMessageId: z.string(),
  position: z.number().int().nonnegative(),
  messageIds: z.array(z.string()).nonempty(),
});
export type CodexRewindPrefix = z.infer<typeof Prefix> & {
  // A compaction replaces the entire context. Its display starts at the
  // beginning of the source thread, including any earlier rewinds.
  sourcePrefixes?: CodexRewindPrefix[];
};
const PrefixTree: z.ZodType<CodexRewindPrefix> = Prefix.extend({
  sourcePrefixes: z.lazy(() => z.array(PrefixTree)).optional(),
});
export const CodexRewindPrefixes = z.array(PrefixTree).default([]);

const Row = z.object({
  ordinal: z.number().int(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  metadata: z.object({ user_input_order: z.number().optional() }).optional(),
});
type RawItem = z.infer<typeof Row>["payload"];
const UserEvent = z.object({ type: z.literal("UserMessage"), id: z.string() });
function userId(item: unknown) {
  return item &&
    typeof item === "object" &&
    "type" in item &&
    item.type === "userMessage" &&
    "id" in item &&
    typeof item.id === "string"
    ? item.id
    : null;
}

// Bound the replay request and individual records, independent of the distance
// from the end of the rollout. Yield null for oversized records so a later
// unrelated turn cannot prevent us from finding an earlier target.
const MAX_REPLAY_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;

async function* reverseRollout(client: CodexThreadHistoryClient, threadId: string) {
  const { thread } = z
    .object({
      thread: z.object({
        id: z.literal(threadId),
        historyMode: z.literal("paginated"),
        path: z.string(),
      }),
    })
    .parse(await client.request("thread/read", { threadId, includeTurns: false }));
  if (!isAbsolute(thread.path) || !basename(thread.path).endsWith(`-${threadId}.jsonl`)) {
    throw new Error("Missing Codex rollout");
  }
  const file = await open(thread.path, "r");
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw new Error("Missing Codex rollout");
    let end = stats.size;
    let pieces: Buffer[] = [];
    let bytes = 0;
    while (end > 0) {
      const length = Math.min(end, CHUNK_BYTES);
      const chunk = Buffer.allocUnsafe(length);
      end -= length;
      const { bytesRead } = await file.read(chunk, 0, length, end);
      if (bytesRead !== length) throw new Error("Incomplete Codex rollout");
      let right = length;
      while (right > 0) {
        const at = chunk.lastIndexOf(10, right - 1);
        const piece = chunk.subarray(at + 1, right);
        bytes += piece.length;
        if (piece.length && bytes <= MAX_REPLAY_BYTES) pieces.push(piece);
        right = at;
        if ((at < 0 && end !== 0) || bytes === 0) continue;
        if (bytes > MAX_REPLAY_BYTES) yield null;
        else yield pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces.toReversed());
        bytes = 0;
        pieces = [];
      }
    }
  } finally {
    await file.close();
  }
}

// Forking before the opening turn already supplies Codex's tools, instructions
// and environment. Replaying that bootstrap would send the instructions twice.
function stripBootstrap(items: RawItem[], position: number) {
  if (position !== 0 || items[0]?.type !== "additional_tools") return;
  if (
    !items
      .slice(1)
      .every(
        (item) => item.type === "message" && (item.role === "developer" || item.role === "user"),
      )
  ) {
    throw new Error("Unrecognized Codex thread bootstrap");
  }
  items.length = 0;
}

function completeItems(items: RawItem[]): boolean {
  const pending = new Map<string, string>();
  for (const item of items) {
    switch (item.type) {
      case "function_call":
      case "custom_tool_call":
        if (typeof item.call_id !== "string" || pending.has(item.call_id)) return false;
        pending.set(item.call_id, item.type + "_output");
        break;
      case "function_call_output":
      case "custom_tool_call_output":
        if (
          typeof item.call_id !== "string" ||
          pending.get(item.call_id) !== item.type ||
          item.output == null
        )
          return false;
        pending.delete(item.call_id);
        break;
      case "compaction":
      case "reasoning":
        if (typeof item.encrypted_content !== "string" || !item.encrypted_content) return false;
        break;
      case "message":
      case "additional_tools":
      case "configuration_update":
      case "web_search_call":
        break;
      default:
        return false;
    }
  }
  return pending.size === 0;
}

type RolloutRow = z.infer<typeof Row>;

function completedUser(row: RolloutRow) {
  if (row.type !== "event_msg" || row.payload.type !== "item_completed") return null;
  return UserEvent.safeParse(row.payload.item).data?.id ?? null;
}

function isRawUser(row: RolloutRow) {
  return (
    row.type === "response_item" &&
    row.payload.type === "message" &&
    row.payload.role === "user" &&
    row.metadata?.user_input_order !== undefined
  );
}

/** Start at the display event for the target. Its preceding raw user item
 * has a different id and must be excluded, even for identical prompts. */
async function* beforeTarget(client: CodexThreadHistoryClient, prefix: CodexRewindPrefix) {
  const marker = Buffer.from(prefix.beforeMessageId);
  let ordinal: number | undefined;
  let target = true;
  let bytes = 0;
  for await (const line of reverseRollout(client, prefix.threadId)) {
    if (ordinal === undefined) {
      if (!line?.includes(marker)) continue;
      const row = Row.parse(JSON.parse(line.toString()));
      if (completedUser(row) !== prefix.beforeMessageId) continue;
      if (row.payload.turn_id !== prefix.turnId) return;
      ordinal = row.ordinal;
      continue;
    }
    if (!line) return;
    const row = Row.parse(JSON.parse(line.toString()));
    if (row.ordinal !== --ordinal) return;
    if (target) {
      if (!isRawUser(row)) return;
      target = false;
      continue;
    }
    if (row.type === "response_item") {
      bytes += Buffer.byteLength(JSON.stringify(row.payload)) + 1;
      if (bytes > MAX_REPLAY_BYTES) return;
    }
    yield { row, remainingBytes: MAX_REPLAY_BYTES - bytes };
  }
}

function boundary(row: RolloutRow) {
  if (row.type === "compacted") return "compacted";
  if (row.type === "event_msg") {
    if (row.payload.type === "task_started") return "start";
    if (row.payload.type === "task_complete" || row.payload.type === "turn_aborted")
      return "invalid";
    return null;
  }
  return ["response_item", "turn_context", "token_usage_record", "world_state"].includes(row.type)
    ? null
    : "invalid";
}

const Replacement = z.object({
  replacement_history: z.array(Row.shape.payload),
  replacement_history_metadata: z.array(
    z.object({
      user_input_order: z.number().optional(),
      retained_source: z.unknown().optional(),
      client_authored: z.boolean(),
    }),
  ),
});

interface Replay {
  items: RawItem[];
  // A fork before the first turn regenerates these items on its first injection.
  bootstrap?: RawItem[];
}

function compactedReplay(
  payload: RawItem,
  later: RawItem[],
  remainingBytes: number,
): Replay | null {
  const { replacement_history: history, replacement_history_metadata: metadata } =
    Replacement.parse(payload);
  if (history.length !== metadata.length || history.at(-1)?.type !== "compaction") return null;
  const bootstrap: RawItem[] = [];
  const items: RawItem[] = [];
  // The replacement interleaves Codex setup with retained user prompts.
  // Some environment messages also use the user role, but have no input order.
  for (const [index, item] of history.entries()) {
    const meta = metadata[index]!;
    if (
      item.type === "additional_tools" ||
      (item.type === "message" &&
        (item.role === "user" || item.role === "developer") &&
        meta.user_input_order === undefined &&
        !meta.retained_source &&
        !meta.client_authored)
    ) {
      bootstrap.push(item);
    } else {
      items.push(item);
    }
  }
  if (
    bootstrap[0]?.type !== "additional_tools" ||
    Buffer.byteLength(JSON.stringify(items)) > remainingBytes
  )
    return null;
  const replay = items.concat(later.toReversed());
  return completeItems(replay) ? { items: replay, bootstrap } : null;
}

export async function readRewindItems(
  client: CodexThreadHistoryClient,
  prefix: CodexRewindPrefix,
): Promise<Replay | null> {
  try {
    const items: RawItem[] = [];
    let index = prefix.messageIds.length;
    let expectRawUser = false;
    let fromFirstUser = 0;
    for await (const { row, remainingBytes } of beforeTarget(client, prefix)) {
      if (expectRawUser !== isRawUser(row)) return null;
      const stop = boundary(row);
      if (stop === "start") {
        if (index !== 0 || row.payload.turn_id !== prefix.turnId) return null;
        items.reverse();
        const initial = items.splice(0, items.length - fromFirstUser);
        stripBootstrap(initial, prefix.position);
        const replay = initial.concat(items);
        return completeItems(replay) ? { items: replay } : null;
      }
      if (stop === "compacted") return compactedReplay(row.payload, items, remainingBytes);
      if (stop) return null;
      const id = completedUser(row);
      if (id !== null) {
        if (row.payload.turn_id !== prefix.turnId || prefix.messageIds[--index] !== id) return null;
      }
      if (row.type === "response_item") items.push(row.payload);
      if (expectRawUser) fromFirstUser = items.length;
      expectRawUser = id !== null;
    }
  } catch {
    // Older, remote, oversized or unavailable rollouts only support whole turns.
  }
  return null;
}

// Codex 0.177.4 serializes absent reasoning content as null on injection.
function persistedForm(item: RawItem) {
  return item.type === "reasoning" ? { content: null, ...item } : item;
}

export async function verifyRewindItems(
  client: CodexThreadHistoryClient,
  threadId: string,
  { items, bootstrap }: Replay,
) {
  let remaining = items.length;
  let setup = bootstrap?.length ?? 0;
  for await (const line of reverseRollout(client, threadId)) {
    if (!line) break;
    const row = Row.parse(JSON.parse(line.toString()));
    if (remaining > 0) {
      if (
        row.type !== "response_item" ||
        !isDeepStrictEqual(persistedForm(row.payload), persistedForm(items[remaining - 1]!))
      )
        break;
      if (--remaining === 0 && !bootstrap) return;
    } else if (row.type === "response_item") {
      // IDs and dynamic environment fields can change on a new thread.
      const expected = bootstrap?.[--setup];
      if (!expected || row.payload.type !== expected.type || row.payload.role !== expected.role)
        break;
    } else if (row.type === "session_meta" && setup === 0) return;
  }
  throw new Error("Codex did not persist the complete rewind prefix");
}

async function* readPrefixRows(
  client: CodexThreadHistoryClient,
  prefix: CodexRewindPrefix,
): AsyncGenerator<CodexHistoryRow> {
  let index = 0;
  const rows = prefix.sourcePrefixes
    ? withRewindPrefixes(
        client,
        readPaginatedHistory(client, prefix.threadId),
        prefix.sourcePrefixes,
      )
    : readPaginatedHistory(client, prefix.threadId, prefix.turnId);
  for await (const row of rows) {
    if (!prefix.sourcePrefixes && row.turnId !== prefix.turnId) break;
    const id = userId(row.item);
    if (id !== null) {
      if (
        id === prefix.beforeMessageId &&
        row.turnId === prefix.turnId &&
        index === prefix.messageIds.length
      )
        return;
      if (id !== prefix.messageIds[index++]) break;
    }
    yield row;
  }
  throw new Error("Codex could not recover the original rewind boundary");
}

export async function* withRewindPrefixes(
  client: CodexThreadHistoryClient,
  rows: AsyncIterable<CodexHistoryRow> | Iterable<CodexHistoryRow>,
  prefixes: readonly CodexRewindPrefix[],
): AsyncGenerator<CodexHistoryRow> {
  let position = 0;
  let index = 0;
  for await (const row of rows) {
    const user = userId(row.item) !== null;
    if (user || position === 0) {
      while (prefixes[index]?.position === position) {
        const prefix = prefixes[index++]!;
        yield* readPrefixRows(client, prefix);
        position += prefix.messageIds.length;
      }
    }
    if (user) position++;
    yield row;
  }
  for (const prefix of prefixes.slice(index)) {
    if (prefix.position !== position) throw new Error("Missing Codex history before rewind");
    yield* readPrefixRows(client, prefix);
    position += prefix.messageIds.length;
  }
}
