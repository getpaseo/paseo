import { readFile } from "node:fs/promises";
import type pino from "pino";
import { CLIENT_DISPLAY_NAME_MAX_LENGTH } from "@getpaseo/protocol/messages";

import { sanitizeClientDisplayText } from "./connected-clients.js";
import { writePrivateFileAtomic } from "./private-files.js";

const FILE_VERSION = 1;

function normalizeClientDisplayName(name: string | null | undefined): string | null {
  return sanitizeClientDisplayText(name, CLIENT_DISPLAY_NAME_MAX_LENGTH);
}

export interface ClientNameStoreOptions {
  write?: (filePath: string, data: string) => Promise<void>;
  /** Called once the names on disk are loaded, so listings taken before then can refresh. */
  onLoaded?: () => void;
}

/**
 * Names the daemon owner gave to client devices, keyed by the device key the connected-clients
 * snapshot reports (`client:<principalId>:<clientId>`). A name replaces the one the client
 * reports about itself wherever the daemon shows that device.
 */
export class ClientNameStore {
  private readonly logger: pino.Logger;
  private readonly filePath: string;
  private readonly write: (filePath: string, data: string) => Promise<void>;
  private readonly loaded: Promise<void>;
  private pending: Promise<unknown>;
  private names = new Map<string, string>();

  constructor(logger: pino.Logger, filePath: string, options: ClientNameStoreOptions = {}) {
    this.logger = logger.child({ component: "client-names" });
    this.filePath = filePath;
    this.write = options.write ?? writePrivateFileAtomic;
    this.loaded = this.loadFromDisk().then(() => options.onLoaded?.());
    this.pending = this.loaded;
  }

  /** Resolves once the names on disk are loaded. */
  whenLoaded(): Promise<void> {
    return this.loaded;
  }

  get(deviceKey: string | undefined): string | null {
    if (!deviceKey) return null;
    return this.names.get(deviceKey) ?? null;
  }

  /**
   * Stores the name, or removes it when the normalized name is empty, and returns the stored
   * name. Writes run one at a time and the in-memory names change only after the write succeeds.
   */
  set(deviceKey: string, name: string | null): Promise<string | null> {
    const run = this.pending.then(() => this.apply(deviceKey, name));
    this.pending = run.catch(() => undefined);
    return run;
  }

  private async apply(deviceKey: string, name: string | null): Promise<string | null> {
    const normalized = normalizeClientDisplayName(name);
    if ((this.names.get(deviceKey) ?? null) === normalized) return normalized;
    const next = new Map(this.names);
    if (normalized) {
      next.set(deviceKey, normalized);
    } else {
      next.delete(deviceKey);
    }
    await this.write(this.filePath, serialize(next));
    this.names = next;
    return normalized;
  }

  private async loadFromDisk(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn({ err: error }, "Failed to read client names; starting without them");
      }
      return;
    }
    try {
      this.names = parse(raw);
    } catch (error) {
      this.logger.warn({ err: error }, "Failed to parse client names; starting without them");
    }
  }
}

function parse(raw: string): Map<string, string> {
  const parsed = JSON.parse(raw) as { names?: unknown };
  const loaded = new Map<string, string>();
  const entries = Array.isArray(parsed.names) ? parsed.names : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const { deviceKey, name } = entry as { deviceKey?: unknown; name?: unknown };
    if (typeof deviceKey !== "string" || !deviceKey) continue;
    const normalized = normalizeClientDisplayName(typeof name === "string" ? name : null);
    if (normalized) loaded.set(deviceKey, normalized);
  }
  return loaded;
}

function serialize(names: ReadonlyMap<string, string>): string {
  const payload = {
    version: FILE_VERSION,
    names: Array.from(names, ([deviceKey, name]) => ({ deviceKey, name })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
