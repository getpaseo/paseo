import {
  classifyLink,
  normalizePersistedExternalProtocol,
  type LinkClassification,
} from "./link-classification.js";

export interface PersistedExternalProtocols {
  version: 1;
  allowedProtocols: string[];
}

export interface ExternalProtocolPromptRequest<TContext = undefined> {
  /** Normalized lowercase protocol including trailing colon, e.g. `"vscode:"`. */
  protocol: string;
  /** Full canonical destination URL, e.g. `"vscode://vscode-remote/..."`. */
  url: string;
  context: TContext;
}

export interface ExternalProtocolPromptResult {
  allowed: boolean;
  alwaysAllow: boolean;
}

export type ExternalProtocolPrompter<TContext = undefined> = (
  request: ExternalProtocolPromptRequest<TContext>,
) => Promise<ExternalProtocolPromptResult>;

export interface ExternalProtocolStorage {
  load(): Promise<readonly string[]>;
  save(protocols: readonly string[]): Promise<void>;
}

export interface ExternalProtocolPolicy<TContext = undefined> {
  classify(rawUrl: unknown): LinkClassification;
  authorize(rawUrl: unknown, context?: TContext): Promise<boolean>;
  listAllowedProtocols(): Promise<string[]>;
  resetAllowedProtocols(): Promise<void>;
}

function assertPersistedExternalProtocols(value: unknown): PersistedExternalProtocols {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid persisted external protocols payload");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "allowedProtocols") {
      throw new Error(`Unrecognized key in persisted external protocols: ${key}`);
    }
  }
  if (record.version !== 1 || !Array.isArray(record.allowedProtocols)) {
    throw new Error("Invalid persisted external protocols schema");
  }
  const allowedProtocols: string[] = [];
  for (const entry of record.allowedProtocols) {
    if (typeof entry !== "string") {
      throw new Error("Persisted external protocol entries must be strings");
    }
    allowedProtocols.push(entry);
  }
  return { version: 1, allowedProtocols };
}

export function parsePersistedExternalProtocols(rawJson: string): string[] {
  const parsed = assertPersistedExternalProtocols(JSON.parse(rawJson));
  const allowed = new Set<string>();
  for (const entry of parsed.allowedProtocols) {
    const normalized = normalizePersistedExternalProtocol(entry);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  return [...allowed].sort();
}

export function serializePersistedExternalProtocols(protocols: readonly string[]): string {
  const allowed = new Set<string>();
  for (const entry of protocols) {
    const normalized = normalizePersistedExternalProtocol(entry);
    if (normalized) {
      allowed.add(normalized);
    }
  }
  const payload: PersistedExternalProtocols = {
    version: 1,
    allowedProtocols: [...allowed].sort(),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Storage-agnostic consent policy state machine for external protocol links.
 * Shared by Desktop (Electron file storage + native dialog) and Mobile
 * (AsyncStorage + in-app confirmation modal).
 */
export function createExternalProtocolPolicy<TContext = undefined>({
  storage,
  prompt,
  onStorageError,
}: {
  storage: ExternalProtocolStorage;
  prompt: ExternalProtocolPrompter<TContext>;
  onStorageError?: (error: unknown) => void;
}): ExternalProtocolPolicy<TContext> {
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
      const entries = await storage.load();
      const allowed = new Set<string>();
      for (const entry of entries) {
        const normalized = normalizePersistedExternalProtocol(entry);
        if (normalized) {
          allowed.add(normalized);
        }
      }
      cachedAllowedProtocols = allowed;
      return allowed;
    } catch (error) {
      onStorageError?.(error);
      cachedAllowedProtocols = new Set();
      return cachedAllowedProtocols;
    }
  }

  async function saveAllowedProtocolsUnlocked(allowed: Set<string>): Promise<void> {
    const sorted = [...allowed].sort();
    try {
      await storage.save(sorted);
      cachedAllowedProtocols = new Set(sorted);
    } catch (error) {
      onStorageError?.(error);
      throw error;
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
      await saveAllowedProtocolsUnlocked(next);
    });
  }

  return {
    classify: classifyLink,

    async authorize(rawUrl: unknown, context?: TContext): Promise<boolean> {
      const classified = classifyLink(rawUrl);
      if (classified.kind === "web") {
        return true;
      }
      // Internal `paseo:` links are routed in-app, never authorized as OS external links.
      if (classified.kind !== "external-protocol") {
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
              context: context as TContext,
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
        await saveAllowedProtocolsUnlocked(new Set());
      });
    },
  };
}
