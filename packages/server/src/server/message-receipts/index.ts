import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { DaemonDatabase } from "../database/index.js";
import { ReceiptLifecycle } from "../receipt-lifecycle.js";
import { importLegacyReceipts } from "./legacy-import.js";
import { MessageReceiptsTable } from "./receipts-table.js";

export { messageReceiptsSchema } from "./receipts-table.js";

const PRUNE_BATCH_SIZE = 5000;

interface SendMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /**
   * Delivers the message. It awaits `beforeDispatch` immediately before the provider can receive
   * the message; a failure before that call proves nothing was submitted and leaves no receipt.
   * Returning `"queued"` hands delivery ownership to the queue, so no completed receipt is written
   * until `complete` is called on dispatch.
   */
  send: (beforeDispatch: () => Promise<void>) => Promise<"queued" | void>;
}

interface AcceptMessageInput {
  agentId: string;
  messageId: string;
  request: unknown;
  /** Saves the message with its new owner. */
  admit: () => Promise<void>;
}

/** The identity `send` and `accept` compare a retried request against. */
export function fingerprintRequest(request: unknown): string {
  return digest(request);
}

export interface LegacyAgentCreation {
  fingerprint: string;
  agentId: string;
  /** `pending` when the daemon stopped before it knew whether the agent was created. */
  state: "pending" | "completed";
}

export interface MessageReceiptsOptions {
  database: DaemonDatabase;
  /** The JSON receipts of daemons from before `paseo.db`, imported once. */
  legacyDirectory: string;
  logger: Logger;
}

/** Owns message delivery receipts; creation is owned by CreationService. */
export class MessageReceipts {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly table: MessageReceiptsTable;
  private readonly lifecycle: ReceiptLifecycle;

  constructor(options: MessageReceiptsOptions) {
    const { database, legacyDirectory } = options;
    const table = new MessageReceiptsTable(database);
    const logger = options.logger.child({ module: "message-receipts" });
    this.table = table;
    this.lifecycle = new ReceiptLifecycle({
      meta: table,
      legacyDirectory,
      logger,
      pruneBatchSize: PRUNE_BATCH_SIZE,
      prune: (beforeMs, limit) => table.pruneCompleted(beforeMs, limit),
      importLegacy: (cutoffMs, signal) =>
        importLegacyReceipts({ directory: legacyDirectory, table, cutoffMs, signal, logger }),
    });
  }

  /** Imports older receipts now instead of on the first message. */
  initialize(): Promise<void> {
    return this.lifecycle.ready();
  }

  /** Stops pruning. Call before closing the database. */
  close(): void {
    this.lifecycle.close();
  }

  // COMPAT(agentRequestReceipts): added in v0.8.0, remove after 2027-03-11 once old creation receipts can expire.
  /** The receipt of an agent created under `idempotencyKey` before creation had its own store. */
  async findLegacyAgentCreation(idempotencyKey: string): Promise<LegacyAgentCreation | null> {
    await this.lifecycle.ready();
    return this.table.get(digest(["create", idempotencyKey]));
  }

  send(input: SendMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, () => this.sendOnce(key, input));
  }

  /**
   * Hands a message to an owner that delivers it later. A delivered message is not handed over
   * again, and no receipt is written until that owner calls `complete`.
   */
  accept(input: AcceptMessageInput): Promise<void> {
    const key = receiptKey(input);
    return this.exclusive(key, async () => {
      if (!this.isDelivered(key, digest(input.request))) await input.admit();
    });
  }

  /** Records the delivery of an accepted message, so a client's retry reads as done. */
  complete(input: { agentId: string; messageId: string; fingerprint: string }): Promise<void> {
    const { agentId, fingerprint } = input;
    const key = receiptKey(input);
    return this.exclusive(key, async () =>
      this.table.save(key, { fingerprint, agentId, state: "completed" }),
    );
  }

  /** One operation per message at a time. */
  private exclusive(key: string, action: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(key);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(() => this.lifecycle.ready())
      .then(action);
    this.pending.set(key, result);
    void result
      .finally(() => {
        if (this.pending.get(key) === result) this.pending.delete(key);
      })
      .catch(() => undefined);
    return result;
  }

  private isDelivered(key: string, fingerprint: string): boolean {
    const existing = this.table.get(key);
    if (!existing) return false;
    if (existing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    if (existing.state === "completed") return true;
    // A provider may have accepted the message before its receipt was committed.
    throw new Error("agent_request_outcome_unknown");
  }

  private async sendOnce(key: string, input: SendMessageInput): Promise<void> {
    const fingerprint = digest(input.request);
    if (this.isDelivered(key, fingerprint)) return;
    const receipt = { fingerprint, agentId: input.agentId };
    const outcome = await input.send(async () =>
      this.table.save(key, { ...receipt, state: "pending" }),
    );
    if (outcome !== "queued") this.table.save(key, { ...receipt, state: "completed" });
  }
}

// Preserve the existing on-disk identity and shape across daemon upgrades.
function receiptKey(input: { agentId: string; messageId: string }): string {
  return digest(["send", input.agentId, input.messageId]);
}

const keyCollator = new Intl.Collator();
const keyCollatorOptions = keyCollator.resolvedOptions();
const canUseAsciiAlphaFastPath =
  (keyCollatorOptions.locale === "en" || keyCollatorOptions.locale.startsWith("en-")) &&
  keyCollatorOptions.collation === "default" &&
  keyCollatorOptions.usage === "sort" &&
  keyCollatorOptions.sensitivity === "variant" &&
  !keyCollatorOptions.ignorePunctuation &&
  !keyCollatorOptions.numeric;

function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  if (canUseAsciiAlphaFastPath) {
    const lenA = a.length;
    const lenB = b.length;
    const minLen = lenA < lenB ? lenA : lenB;
    let i = 0;
    for (; i < minLen; i++) {
      const ca = a.charCodeAt(i);
      const cb = b.charCodeAt(i);
      const la = ca | 32;
      const lb = cb | 32;
      if (la < 97 || la > 122 || lb < 97 || lb > 122) {
        return keyCollator.compare(a, b);
      }
      if (la !== lb) {
        return la - lb;
      }
    }
    if (lenA !== lenB) {
      const next = lenA > lenB ? a.charCodeAt(i) : b.charCodeAt(i);
      const lnext = next | 32;
      if (lnext >= 97 && lnext <= 122) {
        return lenA - lenB;
      }
    }
  }
  return keyCollator.compare(a, b);
}

function quoteString(value: string): string {
  const len = value.length;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
      return JSON.stringify(value);
    }
  }
  return `"${value}"`;
}

function isArrayIndexKey(key: string): boolean {
  const len = key.length;
  if (len === 0 || len > 10) return false;
  const first = key.charCodeAt(0);
  if (first < 48 || first > 57) return false;
  if (len === 1) return true;
  if (first === 48) return false;
  let value = first - 48;
  for (let i = 1; i < len; i++) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return false;
    value = value * 10 + (code - 48);
  }
  return value < 0xffffffff;
}

function sortKeyRange(keys: string[], start: number, end: number): void {
  const count = end - start;
  if (count <= 1) return;

  if (count <= 16) {
    // Insertion sort naturally completes in O(k) comparisons with zero swaps when already sorted.
    for (let i = start + 1; i < end; i++) {
      const current = keys[i]!;
      let j = i - 1;
      if (compareKeys(keys[j]!, current) <= 0) continue;
      keys[j + 1] = keys[j]!;
      j--;
      while (j >= start && compareKeys(keys[j]!, current) > 0) {
        keys[j + 1] = keys[j]!;
        j--;
      }
      keys[j + 1] = current;
    }
    return;
  }

  let sorted = true;
  for (let i = start + 1; i < end; i++) {
    if (compareKeys(keys[i - 1]!, keys[i]!) > 0) {
      sorted = false;
      break;
    }
  }
  if (sorted) return;

  if (start === 0 && end === keys.length) {
    keys.sort(compareKeys);
    return;
  }

  const suffix = keys.slice(start, end).sort(compareKeys);
  for (let i = 0; i < suffix.length; i++) {
    keys[start + i] = suffix[i]!;
  }
}

function sortKeys(keys: string[]): string[] {
  const len = keys.length;
  if (len <= 1) return keys;

  if (!isArrayIndexKey(keys[0]!)) {
    sortKeyRange(keys, 0, len);
    return keys;
  }

  let nonIndexStart = 1;
  while (nonIndexStart < len && isArrayIndexKey(keys[nonIndexStart]!)) {
    nonIndexStart++;
  }
  sortKeyRange(keys, nonIndexStart, len);
  return keys;
}

function serializeCanonicalArray(value: readonly unknown[]): string {
  const len = value.length;
  if (len === 0) return "[]";
  let out = "[";
  for (let i = 0; i < len; i++) {
    if (i > 0) out += ",";
    const item = serializeCanonicalJson(value[i], i);
    out += item === undefined ? "null" : item;
  }
  return `${out}]`;
}

function serializeCanonicalObject(record: Record<string, unknown>): string {
  const keys = sortKeys(Object.keys(record));
  const len = keys.length;
  if (len === 0) return "{}";

  let out = "{";
  let first = true;
  for (let i = 0; i < len; i++) {
    const propKey = keys[i]!;
    const serialized = serializeCanonicalJson(record[propKey], propKey);
    if (serialized === undefined) continue;
    if (first) {
      first = false;
    } else {
      out += ",";
    }
    out += `${quoteString(propKey)}:${serialized}`;
  }
  return `${out}}`;
}

function serializeCanonicalJson(value: unknown, key: string | number): string | undefined {
  if (value !== null && (typeof value === "object" || typeof value === "bigint")) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      value = toJSON.call(value, typeof key === "number" ? String(key) : key);
    }
  }

  if (value === null) return "null";

  switch (typeof value) {
    case "string":
      return quoteString(value);
    case "number":
      return Number.isFinite(value) ? String(value) : "null";
    case "boolean":
      return value ? "true" : "false";
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "bigint":
      throw new TypeError("Do not know how to serialize a BigInt");
    case "object":
      return Array.isArray(value)
        ? serializeCanonicalArray(value)
        : serializeCanonicalObject(value as Record<string, unknown>);
  }
}

function digest(value: unknown): string {
  const canonical = serializeCanonicalJson(value, "");
  return createHash("sha256")
    .update(canonical as string)
    .digest("hex");
}
