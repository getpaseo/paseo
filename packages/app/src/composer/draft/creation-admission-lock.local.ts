const pending = new Map<string, Promise<void>>();

/** Native has one JS owner; serialize independent controllers in that owner as well. */
export async function withLocalCreationAdmissionLock<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = pending.get(key) ?? Promise.resolve();
  const result = previous.then(run);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  pending.set(key, settled);
  try {
    return await result;
  } finally {
    if (pending.get(key) === settled) pending.delete(key);
  }
}
