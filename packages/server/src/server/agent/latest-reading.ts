/**
 * What was last read for each key. Callers share the read under way until the key is expired, and
 * a read that was expired is never published.
 */
export class LatestReading<Key extends object, Value> {
  private readonly values = new WeakMap<Key, Value | undefined>();
  private readonly underway = new WeakMap<Key, Promise<void>>();

  get(key: Key): Value | undefined {
    return this.values.get(key);
  }

  /** The read under way for this key, if there is one. */
  reading(key: Key): Promise<void> | undefined {
    return this.underway.get(key);
  }

  /** Answer with this until the key has been read. */
  seed(key: Key, value: Value | undefined): void {
    this.values.set(key, value);
  }

  /** `load` answers with undefined rather than rejecting. */
  read(key: Key, load: () => Promise<Value | undefined>, onRead: () => void): Promise<void> {
    const shared = this.underway.get(key);
    if (shared) return shared;
    const reading: Promise<void> = load().then((value) => {
      // Expired: whoever waited on this one gets the read that replaced it.
      if (this.underway.get(key) !== reading) return this.underway.get(key);
      this.underway.delete(key);
      this.values.set(key, value);
      onRead();
      return undefined;
    });
    this.underway.set(key, reading);
    return reading;
  }

  /** What the key answers from changed, so the read under way is out of date. */
  expire(key: Key): void {
    this.underway.delete(key);
  }
}
