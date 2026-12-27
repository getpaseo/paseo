import { z } from "zod";
import type { AuthenticationPorts } from "./model";

interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}
const Receipt = z.object({ id: z.string().min(1), submittedPrompt: z.string().nullable() });
interface Scope {
  revision: number;
  pending: Promise<void>;
}
const scopes = new WeakMap<Storage, Map<string, Scope>>();

/** Retain IDs only. A command reserves its write before awaiting the host, so a
 * dismissed view's late response cannot replace a newer view's recovery state.
 * A receipt is retired once its attempt is observed in a terminal state; the host
 * forgets terminal attempts, so keeping it only produces failed recoveries. */
export function openRecoveryStore(
  storage: Storage,
  storageKey: Promise<string>,
): AuthenticationPorts["attempts"] {
  const scope = storageKey.then((key) => {
    let entries = scopes.get(storage);
    if (!entries) {
      entries = new Map();
      scopes.set(storage, entries);
    }
    let entry = entries.get(key);
    if (!entry) {
      entry = { revision: 0, pending: Promise.resolve() };
      entries.set(key, entry);
    }
    return { key, entry };
  });
  const read = async (key: string) => {
    const value = await storage.getItem(key);
    return value ? Receipt.parse(JSON.parse(value)) : null;
  };
  return {
    async read() {
      const { key, entry } = await scope;
      await entry.pending;
      return read(key);
    },
    reserveWrite() {
      const reserved = scope.then(({ entry }) => ++entry.revision);
      void reserved.catch(() => {});
      return async (receipt, options) => {
        const { key, entry } = await scope;
        const revision = await reserved;
        const pending = entry.pending.then(async () => {
          if (revision !== entry.revision) return undefined;
          const existing = await read(key);
          if (revision !== entry.revision) return undefined;
          if (options?.clearPrompt !== undefined) {
            if (existing?.id === receipt.id && existing.submittedPrompt === options.clearPrompt) {
              await storage.setItem(key, JSON.stringify({ id: receipt.id, submittedPrompt: null }));
            }
            return undefined;
          }
          // A start reply for the same active attempt must not erase proof that
          // input was already submitted, even when its acknowledgement was lost.
          const submittedPrompt =
            receipt.submittedPrompt ??
            (existing?.id === receipt.id ? existing.submittedPrompt : null);
          await storage.setItem(key, JSON.stringify({ id: receipt.id, submittedPrompt }));
          return undefined;
        });
        entry.pending = pending.catch(() => {});
        await pending;
      };
    },
    async retire(id) {
      const { key, entry } = await scope;
      const pending = entry.pending.then(async () => {
        // Only the receipt for this attempt goes; a newer attempt's receipt stays.
        if ((await read(key))?.id === id) await storage.removeItem(key);
        return undefined;
      });
      entry.pending = pending.catch(() => {});
      await pending;
    },
  };
}
