export interface CredentialStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

type Read = { ok: true; value: string | null } | { ok: false; error: unknown };

/**
 * Stores values in `vault` and moves in any value an older build left in `plainStorage`.
 *
 * The vault copy wins whenever both exist: this build writes the vault first and removes the
 * plain copy second, so a plain copy next to a vault copy is either the same value (a move that
 * stopped before its scrub) or an older one (a write that stopped before its scrub). A plain copy
 * stays put until the vault holds the value, so no step of a move can lose it, and it stays
 * readable while the vault cannot be read. A plain copy that fails to go is removed on a later
 * read or write.
 */
export function createCredentialStorage(input: {
  vault: CredentialStorage;
  plainStorage: CredentialStorage;
}): CredentialStorage {
  const { vault, plainStorage } = input;
  let tail: Promise<unknown> = Promise.resolve();

  // A read that moves a plain value writes the vault, so operations run one at a time.
  function inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  }

  async function read(store: CredentialStorage, key: string): Promise<Read> {
    try {
      return { ok: true, value: await store.getItem(key) };
    } catch (error) {
      return { ok: false, error };
    }
  }

  async function removePlainCopy(key: string): Promise<void> {
    try {
      await plainStorage.removeItem(key);
    } catch (error) {
      // The vault holds the value and wins over this copy until a later call removes it.
      console.warn("[CredentialStorage] Failed to remove a plain copy", error);
    }
  }

  async function moveIntoVault(key: string, value: string): Promise<void> {
    try {
      await vault.setItem(key, value);
    } catch (error) {
      // The plain copy stays readable and the next launch tries again.
      console.warn("[CredentialStorage] Failed to move a stored value into the vault", error);
      return;
    }
    await removePlainCopy(key);
  }

  return {
    getItem: (key) =>
      inOrder(async () => {
        const plain = await read(plainStorage, key);
        const stored = await read(vault, key);
        if (stored.ok && stored.value !== null) {
          if (!plain.ok || plain.value !== null) await removePlainCopy(key);
          return stored.value;
        }
        // With no vault value, only plain storage can say whether a value exists.
        if (!plain.ok) throw plain.error;
        if (!stored.ok) {
          if (plain.value === null) throw stored.error;
          // The plain copy has not moved yet, so it stays readable while the vault is unavailable.
          console.warn("[CredentialStorage] Failed to read the vault", stored.error);
          return plain.value;
        }
        if (plain.value !== null) await moveIntoVault(key, plain.value);
        return plain.value;
      }),
    setItem: (key, value) =>
      inOrder(async () => {
        await vault.setItem(key, value);
        await removePlainCopy(key);
      }),
    removeItem: (key) =>
      inOrder(async () => {
        await vault.removeItem(key);
        await plainStorage.removeItem(key);
      }),
  };
}
