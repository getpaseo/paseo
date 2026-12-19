import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../atomic-file.js";

export const NO_PROJECT_MEMORY_KEY = "no-project";

/** Rejects ids that could escape the memory directory through path separators or dots. */
export function sanitizeMemoryKey(value: string): string {
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid memory key: ${value}`);
  }
  return trimmed;
}

export interface BotMemoryRecord {
  content: string;
  updatedAt: string | null;
}

function memoryFilePath(input: { paseoHome: string; botId: string; projectId?: string }): string {
  const botDir = sanitizeMemoryKey(input.botId);
  const projectFile = `${sanitizeMemoryKey(input.projectId ?? NO_PROJECT_MEMORY_KEY)}.md`;
  return path.join(input.paseoHome, "bot-memory", botDir, projectFile);
}

/**
 * Markdown project memory per `(botId, projectId)` under
 * `$PASEO_HOME/bot-memory/{botId}/{projectId || "no-project"}.md`. A missing file reads as empty
 * content with no timestamp; writes are atomic.
 */
export class BotMemoryStore {
  private readonly paseoHome: string;
  private readonly now: () => Date;

  constructor(paseoHome: string, options: { now?: () => Date } = {}) {
    this.paseoHome = paseoHome;
    this.now = options.now ?? (() => new Date());
  }

  async read(botId: string, projectId?: string): Promise<BotMemoryRecord> {
    const filePath = memoryFilePath({ paseoHome: this.paseoHome, botId, projectId });
    try {
      const content = await fs.readFile(filePath, "utf8");
      return { content, updatedAt: extractUpdatedAt(content) };
    } catch {
      return { content: "", updatedAt: null };
    }
  }

  async write(botId: string, projectId: string | undefined, content: string): Promise<Date> {
    const updatedAt = this.now();
    await writeFileAtomic(
      memoryFilePath({ paseoHome: this.paseoHome, botId, projectId }),
      formatMemoryContent(content, updatedAt),
    );
    return updatedAt;
  }
}

/**
 * The memory timestamp is a single HTML comment line; readers use it for display, and the
 * injected prompt keeps the body unchanged.
 */
const UPDATED_AT_PREFIX = "<!-- paseo-updated-at:";

export function formatMemoryContent(content: string, updatedAt: Date): string {
  const stamp = `${UPDATED_AT_PREFIX}${updatedAt.toISOString()} -->`;
  const body = content.replace(/^<!-- paseo-updated-at:.*? -->\r?\n?/m, "");
  return `${stamp}\n${body}`;
}

function extractUpdatedAt(content: string): string | null {
  const match = content.match(/^<!-- paseo-updated-at:(.*?) -->/m);
  return match?.[1]?.trim() || null;
}
