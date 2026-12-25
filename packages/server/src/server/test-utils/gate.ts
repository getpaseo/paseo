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
    /** Waits for the point to be reached, failing with `operation`'s result if it ends first. */
    async enteredDuring(operation: Promise<unknown>): Promise<void> {
      const endedFirst = operation.then((result) => {
        throw new Error(`Ended before reaching the gate: ${JSON.stringify(result)}`);
      });
      await Promise.race([entered.promise, endedFirst]);
    },
    async pass(): Promise<void> {
      entered.resolve();
      await released.promise;
    },
  };
}
