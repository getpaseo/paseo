import { readFile } from "node:fs/promises";
import type pino from "pino";
import {
  ClientNotificationFilterWireSchema,
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  cloneClientNotificationFilter,
  isDefaultClientNotificationFilter,
  normalizeClientNotificationFilter,
  type ClientNotificationFilter,
} from "@getpaseo/protocol/notification-filters";

import { ensurePrivateFileAsync, writePrivateFileAtomic } from "./private-files.js";

/**
 * Persists per-client entity metadata notification filters in `$PASEO_HOME/notification-filters.json`.
 */
export class ClientNotificationFilterStore {
  private readonly logger: pino.Logger;
  private filters = new Map<string, ClientNotificationFilter>();
  private readonly filePath: string;
  private readonly write: typeof writePrivateFileAtomic;
  private readonly loadPromise: Promise<void>;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    logger: pino.Logger,
    filePath: string,
    write: typeof writePrivateFileAtomic = writePrivateFileAtomic,
  ) {
    this.logger = logger.child({ component: "notification-filter-store" });
    this.filePath = filePath;
    this.write = write;
    this.loadPromise = this.loadFromDisk();
  }

  ensureLoaded(): Promise<void> {
    return this.loadPromise;
  }

  get(clientId: string | null | undefined): ClientNotificationFilter {
    const normalized = typeof clientId === "string" ? clientId.trim() : "";
    if (!normalized) {
      return cloneClientNotificationFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER);
    }
    const stored = this.filters.get(normalized);
    return stored
      ? cloneClientNotificationFilter(stored)
      : cloneClientNotificationFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER);
  }

  async getAsync(clientId: string | null | undefined): Promise<ClientNotificationFilter> {
    await this.loadPromise;
    return this.get(clientId);
  }

  async set(clientId: string, rawInput: unknown): Promise<ClientNotificationFilter> {
    const normalizedClientId = clientId.trim();
    if (!normalizedClientId) {
      throw new Error("Client ID is required");
    }
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      await this.loadPromise;
      const parsed = ClientNotificationFilterWireSchema.parse(rawInput);
      const normalized = normalizeClientNotificationFilter(parsed);

      const next = new Map(this.filters);
      if (isDefaultClientNotificationFilter(normalized)) {
        next.delete(normalizedClientId);
      } else {
        next.set(normalizedClientId, normalized);
      }

      await this.persist(next);
      this.filters = next;
      return cloneClientNotificationFilter(normalized);
    } finally {
      release();
    }
  }

  hasAnyActiveFilter(): boolean {
    for (const filter of this.filters.values()) {
      if (filter.mode === "selected") {
        return true;
      }
    }
    return false;
  }

  private async loadFromDisk(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      await ensurePrivateFileAsync(this.filePath);
      const parsed = JSON.parse(raw) as { filters?: unknown };
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const rawFilters = parsed.filters;
      if (!rawFilters || typeof rawFilters !== "object" || Array.isArray(rawFilters)) {
        return;
      }
      const loaded = new Map<string, ClientNotificationFilter>();
      for (const [key, value] of Object.entries(rawFilters as Record<string, unknown>)) {
        const clientId = key.trim();
        if (!clientId) continue;
        const normalized = normalizeClientNotificationFilter(value);
        if (!isDefaultClientNotificationFilter(normalized)) {
          loaded.set(clientId, normalized);
        }
      }
      this.filters = loaded;
      this.logger.info({ total: this.filters.size }, "Loaded client notification filters");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to load client notification filters");
    }
  }

  private async persist(filters: ReadonlyMap<string, ClientNotificationFilter>): Promise<void> {
    try {
      const serialized =
        JSON.stringify(
          {
            version: 1,
            filters: Object.fromEntries(filters),
          },
          null,
          2,
        ) + "\n";
      await this.write(this.filePath, serialized);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to persist client notification filters");
      throw err;
    }
  }
}
