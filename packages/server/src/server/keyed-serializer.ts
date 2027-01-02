/** Runs async operations sequentially per key while cleaning up idle queue tails. */
export function createKeyedSerializer() {
  const pending = new Map<string, Promise<void>>();

  async function run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = pending.get(key) ?? Promise.resolve();
    const result = previous.then(action);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    pending.set(key, tail);
    try {
      return await result;
    } finally {
      if (pending.get(key) === tail) {
        pending.delete(key);
      }
    }
  }

  async function drainAll(): Promise<void> {
    while (pending.size > 0) {
      await Promise.all(Array.from(pending.values()));
    }
  }

  return { run, drainAll };
}
