import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { z } from "zod";

const EXTERNAL_PROTOCOLS_FILENAME = "external-protocols.json";
const VALID_PROTOCOL_PATTERN = /^[a-z][a-z0-9+.-]*:$/;

const ALWAYS_ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

const ALWAYS_BLOCKED_PROTOCOLS = new Set([
  "javascript:",
  "data:",
  "blob:",
  "about:",
  "file:",
  "vbscript:",
  "paseo:",
  "ms-msdt:",
  "search-ms:",
  "ms-appinstaller:",
  "smb:",
  "afp:",
  "nfs:",
]);

const PersistedExternalProtocolsSchema = z.strictObject({
  version: z.literal(1),
  allowedProtocols: z.array(z.string()),
});

export type ExternalProtocolClassification =
  | { kind: "allow"; protocol: string; url: string }
  | { kind: "block"; protocol: string | null }
  | { kind: "prompt"; protocol: string; url: string };

export interface ExternalProtocolPromptRequest {
  /** Normalized lowercase protocol including trailing colon, e.g. `"vscode:"`. */
  protocol: string;
  /** Full canonical destination URL, e.g. `"vscode://vscode-remote/..."`. */
  url: string;
  parentWindow: BrowserWindow | null;
}

export interface ExternalProtocolPromptResult {
  allowed: boolean;
  alwaysAllow: boolean;
}

export type ExternalProtocolPrompter = (
  request: ExternalProtocolPromptRequest,
) => Promise<ExternalProtocolPromptResult>;

export interface ExternalProtocolPolicy {
  classify(rawUrl: unknown): ExternalProtocolClassification;
  authorize(rawUrl: unknown, options?: { parentWindow?: BrowserWindow | null }): Promise<boolean>;
  listAllowedProtocols(): Promise<string[]>;
  resetAllowedProtocols(): Promise<void>;
}

function normalizePersistedProtocol(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!VALID_PROTOCOL_PATTERN.test(trimmed)) {
    return null;
  }
  if (ALWAYS_ALLOWED_PROTOCOLS.has(trimmed) || ALWAYS_BLOCKED_PROTOCOLS.has(trimmed)) {
    return null;
  }
  return trimmed;
}

export function classifyExternalProtocol(rawUrl: unknown): ExternalProtocolClassification {
  if (typeof rawUrl !== "string" || !URL.canParse(rawUrl)) {
    return { kind: "block", protocol: null };
  }
  const parsed = new URL(rawUrl);
  const protocol = parsed.protocol.toLowerCase();
  if (!VALID_PROTOCOL_PATTERN.test(protocol)) {
    return { kind: "block", protocol: null };
  }
  if (ALWAYS_ALLOWED_PROTOCOLS.has(protocol)) {
    return { kind: "allow", protocol, url: parsed.href };
  }
  if (ALWAYS_BLOCKED_PROTOCOLS.has(protocol)) {
    return { kind: "block", protocol };
  }
  return { kind: "prompt", protocol, url: parsed.href };
}

export function createExternalProtocolPolicy({
  userDataPath,
  prompt,
  onStorageError,
}: {
  userDataPath: string;
  prompt: ExternalProtocolPrompter;
  onStorageError?: (error: unknown) => void;
}): ExternalProtocolPolicy {
  const filePath = path.join(userDataPath, EXTERNAL_PROTOCOLS_FILENAME);
  let cachedAllowedProtocols: Set<string> | null = null;
  let storageQueue: Promise<void> = Promise.resolve();
  let promptQueue: Promise<void> = Promise.resolve();
  let resetGeneration = 0;
  const inFlightUrls = new Set<string>();

  function enqueueStorage<T>(operation: () => Promise<T>): Promise<T> {
    const result = storageQueue.then(operation, operation);
    storageQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function enqueuePrompt<T>(operation: () => Promise<T>): Promise<T> {
    const result = promptQueue.then(operation, operation);
    promptQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function loadAllowedProtocolsUnlocked(): Promise<Set<string>> {
    if (cachedAllowedProtocols !== null) {
      return cachedAllowedProtocols;
    }

    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = PersistedExternalProtocolsSchema.parse(JSON.parse(raw));
      const allowed = new Set<string>();
      for (const entry of parsed.allowedProtocols) {
        const normalized = normalizePersistedProtocol(entry);
        if (normalized) {
          allowed.add(normalized);
        }
      }
      cachedAllowedProtocols = allowed;
      return allowed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        onStorageError?.(error);
      }
      cachedAllowedProtocols = new Set();
      return cachedAllowedProtocols;
    }
  }

  async function writeAllowedProtocolsUnlocked(allowed: Set<string>): Promise<void> {
    const tempFilePath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    const sorted = [...allowed].sort();
    try {
      await mkdir(userDataPath, { recursive: true });
      await writeFile(
        tempFilePath,
        `${JSON.stringify({ version: 1, allowedProtocols: sorted }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      await rename(tempFilePath, filePath);
      cachedAllowedProtocols = new Set(sorted);
    } catch (error) {
      onStorageError?.(error);
      throw error;
    } finally {
      await rm(tempFilePath, { force: true });
    }
  }

  async function loadAllowedProtocols(): Promise<Set<string>> {
    return enqueueStorage(() => loadAllowedProtocolsUnlocked());
  }

  async function addAllowedProtocol(protocol: string, expectedGeneration: number): Promise<void> {
    await enqueueStorage(async () => {
      if (resetGeneration !== expectedGeneration) {
        return;
      }
      const current = await loadAllowedProtocolsUnlocked();
      if (current.has(protocol)) {
        return;
      }
      const next = new Set(current);
      next.add(protocol);
      await writeAllowedProtocolsUnlocked(next);
    });
  }

  return {
    classify: classifyExternalProtocol,

    async authorize(
      rawUrl: unknown,
      options?: { parentWindow?: BrowserWindow | null },
    ): Promise<boolean> {
      const classified = classifyExternalProtocol(rawUrl);
      if (classified.kind === "allow") {
        return true;
      }
      if (classified.kind === "block") {
        return false;
      }

      if (cachedAllowedProtocols?.has(classified.protocol)) {
        return true;
      }

      if (inFlightUrls.has(classified.url)) {
        return false;
      }

      inFlightUrls.add(classified.url);
      try {
        return await enqueuePrompt(async () => {
          const allowed = await loadAllowedProtocols();
          if (allowed.has(classified.protocol)) {
            return true;
          }

          const generationAtStart = resetGeneration;
          let result: ExternalProtocolPromptResult;
          try {
            result = await prompt({
              protocol: classified.protocol,
              url: classified.url,
              parentWindow: options?.parentWindow ?? null,
            });
          } catch {
            return false;
          }

          if (!result.allowed) {
            return false;
          }

          if (result.alwaysAllow && resetGeneration === generationAtStart) {
            try {
              await addAllowedProtocol(classified.protocol, generationAtStart);
            } catch {
              // The user explicitly approved this open; storage errors are reported via onStorageError.
            }
          }

          return true;
        });
      } finally {
        inFlightUrls.delete(classified.url);
      }
    },

    async listAllowedProtocols(): Promise<string[]> {
      const allowed = await loadAllowedProtocols();
      return [...allowed].sort();
    },

    async resetAllowedProtocols(): Promise<void> {
      resetGeneration += 1;
      await enqueueStorage(async () => {
        await writeAllowedProtocolsUnlocked(new Set());
      });
    },
  };
}
