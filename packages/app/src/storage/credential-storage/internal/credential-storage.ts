export interface CredentialStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/**
 * Stores values in `vault` and moves in any value an older build left in `plainStorage`.
 *
 * The vault copy wins whenever both exist: this build writes the vault first and removes the
 * plain copy second, so a plain copy next to a vault copy is either the same value (a move that
 * stopped before its scrub) or an older one (a write that stopped before its scrub). A plain copy
 * stays put until the vault holds the value, so no step of a move can lose it, and it stays
 * readable while the vault cannot be read.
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

  async function moveIntoVault(key: string, value: string): Promise<void> {
    try {
      await vault.setItem(key, value);
    } catch (error) {
      // The plain copy stays readable and the next launch tries again.
      console.warn("[CredentialStorage] Failed to move a stored value into the vault", error);
      return;
    }
    await plainStorage.removeItem(key);
  }

  return {
    getItem: (key) =>
      inOrder(async () => {
        const plain = await plainStorage.getItem(key);
        let stored: string | null;
        try {
          stored = await vault.getItem(key);
        } catch (error) {
          if (plain === null) throw error;
          // The plain copy has not moved yet, so it stays readable while the vault is unavailable.
          console.warn("[CredentialStorage] Failed to read the vault", error);
          return plain;
        }
        if (stored !== null) {
          if (plain !== null) await plainStorage.removeItem(key);
          return stored;
        }
        if (plain !== null) await moveIntoVault(key, plain);
        return plain;
      }),
    setItem: (key, value) =>
      inOrder(async () => {
        await vault.setItem(key, value);
        await plainStorage.removeItem(key);
      }),
    removeItem: (key) =>
      inOrder(async () => {
        await vault.removeItem(key);
        await plainStorage.removeItem(key);
      }),
  };
}
