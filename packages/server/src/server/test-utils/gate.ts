/** A point code under test stops at until the test lets it through. */
export function gate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    released: released.promise,
    /** Report that the point was reached without waiting at it. */
    enter: () => entered.resolve(),
    release: () => released.resolve(),
    async pass(): Promise<void> {
      entered.resolve();
      await released.promise;
    },
  };
}
