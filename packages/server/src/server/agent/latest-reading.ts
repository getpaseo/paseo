/**
 * What was last read for each key. Reads of one key may overlap; an older one never overwrites a
 * newer one, and everyone waiting on it gets the newer result.
 */
export class LatestReading<Key extends object, Value> {
  private readonly values = new WeakMap<Key, Value | undefined>();
  private readonly reads = new WeakMap<Key, Promise<void>>();

  get(key: Key): Value | undefined {
    return this.values.get(key);
  }

  read(key: Key, load: () => Promise<Value | undefined>, onRead: () => void): Promise<void> {
    const reading: Promise<void> = load().then((value) => {
      const newest = this.reads.get(key);
      if (newest !== reading) return newest;
      this.values.set(key, value);
      onRead();
      return undefined;
    });
    this.reads.set(key, reading);
    return reading;
  }
}
