import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { Logger } from "pino";
import { z } from "zod";

import { writePrivateFileAtomic } from "../../../private-files.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { STANDARD_BUILT_IN_CLAUDE_ALIASES } from "./model-manifest.js";
import { resolveFixedClaudeContextWindow } from "./models.js";

const STORE_VERSION = 1 as const;
const MAX_LEARNED_WINDOWS = 128;
const CLAUDE_CONTEXT_WINDOWS_SUBDIR = "claude-context-windows";

const PersistedContextWindowsSchema = z
  .object({
    version: z.literal(STORE_VERSION),
    windows: z.record(z.string(), z.number().int().positive()),
  })
  .strip();

/**
 * Derive an isolated cache file path for one Claude provider/profile configuration so sibling
 * profiles each own a single writer and never overwrite or leak each other's learned limits.
 */
export function resolveClaudeContextWindowCachePath(input: {
  providerCacheDir: string | undefined;
  profileId: string;
  runtimeSettings?: ProviderRuntimeSettings;
}): string | undefined {
  if (!input.providerCacheDir) {
    return undefined;
  }
  const sortedEnv = input.runtimeSettings?.env
    ? Object.entries(input.runtimeSettings.env).sort(([a], [b]) => a.localeCompare(b))
    : null;
  const scopeHash = createHash("sha256")
    .update(JSON.stringify([input.profileId, input.runtimeSettings?.command ?? null, sortedEnv]))
    .digest("hex")
    .slice(0, 16);
  return path.join(input.providerCacheDir, CLAUDE_CONTEXT_WINDOWS_SUBDIR, `${scopeHash}.json`);
}

/**
 * Best-effort persistence for Claude model context windows learned passively from live turns
 * (`result.modelUsage[model].contextWindow`) for models lacking a manifest context window.
 */
export class ClaudeContextWindowStore {
  private readonly windows = new Map<string, number>();
  // Rebuilt on hydration/mutation so synchronous callers receive an immutable view.
  private view: ReadonlyMap<string, number> = new Map();
  private readonly loadPromise: Promise<void>;
  private writeLane: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string | undefined,
    private readonly logger: Logger,
  ) {
    this.loadPromise = filePath ? this.loadFromDisk(filePath) : Promise.resolve();
  }

  /** Wait for initial disk hydration and return an immutable view of learned limits. */
  async load(): Promise<ReadonlyMap<string, number>> {
    await this.loadPromise;
    return this.view;
  }

  /**
   * Current immutable view for synchronous session reads after `load()` has resolved.
   * Empty until initial disk hydration finishes.
   */
  current(): ReadonlyMap<string, number> {
    return this.view;
  }

  /**
   * Record a runtime-observed context window for a model lacking a fixed limit.
   * Returns true if the stored value changed.
   */
  learn(modelId: string | null | undefined, contextWindowMaxTokens: number): boolean {
    const trimmed = typeof modelId === "string" ? modelId.trim() : "";
    if (
      !trimmed ||
      !Number.isFinite(contextWindowMaxTokens) ||
      contextWindowMaxTokens <= 0 ||
      STANDARD_BUILT_IN_CLAUDE_ALIASES.has(trimmed.toLowerCase()) ||
      resolveFixedClaudeContextWindow(trimmed) !== undefined
    ) {
      return false;
    }
    const normalizedTokens = Math.round(contextWindowMaxTokens);
    if (this.windows.get(trimmed) === normalizedTokens) {
      return false;
    }
    // Refresh insertion order so pruning evicts the least-recently-updated entries.
    this.windows.delete(trimmed);
    this.windows.set(trimmed, normalizedTokens);
    this.prune();
    this.view = new Map(this.windows);
    if (this.filePath) {
      this.scheduleWrite(this.filePath);
    }
    return true;
  }

  async flush(): Promise<void> {
    await this.loadPromise;
    await this.writeLane;
  }

  private async loadFromDisk(filePath: string): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        this.logger.warn(
          { err: error, filePath },
          "Failed to read Claude learned context windows cache; starting empty",
        );
      }
      return;
    }

    try {
      const parsed = PersistedContextWindowsSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        this.logger.warn(
          { filePath, issues: parsed.error.issues.length },
          "Ignoring invalid Claude learned context windows cache",
        );
        return;
      }
      for (const [modelId, tokens] of Object.entries(parsed.data.windows)) {
        this.windows.set(modelId, tokens);
      }
      this.prune();
      this.view = new Map(this.windows);
    } catch (error) {
      this.logger.warn(
        { err: error, filePath },
        "Failed to parse Claude learned context windows cache; starting empty",
      );
    }
  }

  private prune(): void {
    while (this.windows.size > MAX_LEARNED_WINDOWS) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }

  private scheduleWrite(filePath: string): void {
    this.writeLane = this.writeLane
      .then(() => this.loadPromise)
      .then(() =>
        writePrivateFileAtomic(
          filePath,
          `${JSON.stringify(
            {
              version: STORE_VERSION,
              windows: Object.fromEntries(this.windows.entries()),
            },
            null,
            2,
          )}\n`,
        ),
      )
      .catch((error) => {
        this.logger.warn(
          { err: error, filePath },
          "Failed to persist Claude learned context windows cache",
        );
      });
  }
}
