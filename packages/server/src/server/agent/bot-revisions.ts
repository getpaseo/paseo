import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  AgentProfileSchema,
  BotRevisionEntrySchema,
  type AgentProfile,
  type BotRevisionEntry,
} from "@getpaseo/protocol/messages";
import { writeJsonFileAtomic } from "../atomic-file.js";

export type BotRevisionSource = BotRevisionEntry["source"];

export const BOT_REVISION_LIMIT = 30;

function generateRevisionId(): string {
  return `rev_${randomBytes(8).toString("hex")}`;
}

/** Rejects ids that could escape the revisions directory through path separators or dots. */
function sanitizeBotId(botId: string): string {
  const trimmed = botId.trim();
  if (!/^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/i.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid Bot id: ${botId}`);
  }
  return trimmed;
}

function revisionsFilePath(revisionsDir: string, botId: string): string {
  return path.join(revisionsDir, `${sanitizeBotId(botId)}.json`);
}

/**
 * Per-Bot revision history under `$PASEO_HOME/bot-revisions/{botId}.json`. Each unlocked-Bot
 * change snapshots the full profile; the newest `BOT_REVISION_LIMIT` entries survive.
 */
export class BotRevisionStore {
  private readonly revisionsDir: string;
  private readonly now: () => Date;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(paseoHome: string, options: { now?: () => Date } = {}) {
    this.revisionsDir = path.join(paseoHome, "bot-revisions");
    this.now = options.now ?? (() => new Date());
  }

  async list(botId: string): Promise<BotRevisionEntry[]> {
    const filePath = revisionsFilePath(this.revisionsDir, botId);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => parseRevisionEntry(entry))
      .filter((entry): entry is BotRevisionEntry => entry !== null);
  }

  async get(botId: string, revisionId: string): Promise<BotRevisionEntry | null> {
    const revisions = await this.list(botId);
    return revisions.find((revision) => revision.revisionId === revisionId) ?? null;
  }

  /**
   * Snapshots the profile with its source. Serialization is queued so concurrent record calls
   * for one Bot keep their order, matching the serialized `daemonConfigStore.patch` writes that
   * precede them.
   */
  record(
    bot: AgentProfile,
    source: BotRevisionSource,
    options: { summary?: string } = {},
  ): Promise<BotRevisionEntry> {
    const entry: BotRevisionEntry = {
      revisionId: generateRevisionId(),
      botId: bot.id,
      createdAt: this.now().toISOString(),
      source,
      ...(options.summary ? { summary: options.summary } : {}),
      snapshot: bot,
    };
    return this.enqueue(async () => {
      const revisions = await this.list(bot.id);
      const next = [entry, ...revisions].slice(0, BOT_REVISION_LIMIT);
      await writeJsonFileAtomic(revisionsFilePath(this.revisionsDir, bot.id), next);
      return entry;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.catch(() => {});
    return result;
  }
}

function parseRevisionEntry(value: unknown): BotRevisionEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const parsed = BotRevisionEntrySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The persisted snapshot of an unlocked Bot, re-validated against the current profile schema so
 * a revision recorded by an older daemon still parses.
 */
export function parseRevisionSnapshot(value: unknown): AgentProfile | null {
  const parsed = AgentProfileSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
