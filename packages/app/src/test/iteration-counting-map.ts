/** A map that counts how many times it has been walked. */
export class IterationCountingMap<K, V> extends Map<K, V> {
  iterations = 0;
  override values() {
    this.iterations += 1;
    return super.values();
  }
  override entries() {
    this.iterations += 1;
    return super.entries();
  }
  override [Symbol.iterator]() {
    this.iterations += 1;
    return super[Symbol.iterator]();
  }
}
