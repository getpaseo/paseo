import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createExternalProtocolPolicy,
  parsePersistedExternalProtocols,
  serializePersistedExternalProtocols,
  type ExternalProtocolPolicy,
  type ExternalProtocolPromptResult,
  type ExternalProtocolStorage,
} from "@getpaseo/protocol/external-protocol-policy";

export const MOBILE_EXTERNAL_PROTOCOLS_STORAGE_KEY = "@paseo:external-protocols";

export interface PendingExternalProtocolPrompt {
  id: number;
  protocol: string;
  url: string;
}

interface PendingPromptEntry {
  request: PendingExternalProtocolPrompt;
  resolve: (result: ExternalProtocolPromptResult) => void;
}

export class ExternalProtocolPromptQueue {
  private pending: PendingPromptEntry | null = null;
  private nextRequestId = 1;
  private readonly listeners = new Set<() => void>();

  getPending(): PendingExternalProtocolPrompt | null {
    return this.pending?.request ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  ask(input: { protocol: string; url: string }): Promise<ExternalProtocolPromptResult> {
    if (this.pending) {
      this.pending.resolve({ allowed: false, alwaysAllow: false });
    }
    const request: PendingExternalProtocolPrompt = {
      id: this.nextRequestId++,
      protocol: input.protocol,
      url: input.url,
    };
    return new Promise<ExternalProtocolPromptResult>((resolve) => {
      this.pending = { request, resolve };
      this.emit();
    });
  }

  answer(requestId: number, result: ExternalProtocolPromptResult): void {
    if (this.pending?.request.id !== requestId) {
      return;
    }
    const { resolve } = this.pending;
    this.pending = null;
    this.emit();
    resolve(result);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export interface MobileExternalProtocolRuntime {
  policy: ExternalProtocolPolicy;
  prompts: ExternalProtocolPromptQueue;
}

export function createMobileExternalProtocolRuntime(
  storage: ExternalProtocolStorage = createAsyncExternalProtocolStorage(),
  onStorageError?: (error: unknown) => void,
): MobileExternalProtocolRuntime {
  const prompts = new ExternalProtocolPromptQueue();
  const policy = createExternalProtocolPolicy({
    storage,
    prompt: ({ protocol, url }) => prompts.ask({ protocol, url }),
    onStorageError:
      onStorageError ??
      ((error) => {
        console.warn("[ExternalProtocol] Failed to read or persist allowed protocols", error);
      }),
  });
  return { policy, prompts };
}

function createAsyncExternalProtocolStorage(): ExternalProtocolStorage {
  return {
    async load(): Promise<readonly string[]> {
      const raw = await AsyncStorage.getItem(MOBILE_EXTERNAL_PROTOCOLS_STORAGE_KEY);
      if (!raw) {
        return [];
      }
      return parsePersistedExternalProtocols(raw);
    },
    async save(protocols: readonly string[]): Promise<void> {
      await AsyncStorage.setItem(
        MOBILE_EXTERNAL_PROTOCOLS_STORAGE_KEY,
        serializePersistedExternalProtocols(protocols),
      );
    },
  };
}

let sharedMobileRuntime: MobileExternalProtocolRuntime | null = null;

export function getMobileExternalProtocolRuntime(): MobileExternalProtocolRuntime {
  sharedMobileRuntime ??= createMobileExternalProtocolRuntime();
  return sharedMobileRuntime;
}

export function resetSharedMobileExternalProtocolRuntimeForTests(): void {
  sharedMobileRuntime = null;
}
