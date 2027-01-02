/**
 * Runs best-effort teardown steps while keeping synchronous steps synchronous,
 * collecting failures so callers can either throw or log them after all steps run.
 */
export interface TeardownCollector {
  readonly hasErrors: boolean;
  run(step: (() => void) | null | undefined): void;
  runAsync(step: () => Promise<void> | undefined): Promise<void>;
  collectSettled(results: readonly PromiseSettledResult<unknown>[]): void;
  toError(aggregateMessage: string): unknown;
}

export function createTeardownCollector(): TeardownCollector {
  const errors: unknown[] = [];

  return {
    get hasErrors() {
      return errors.length > 0;
    },
    run(step) {
      if (!step) return;
      try {
        step();
      } catch (error) {
        errors.push(error);
      }
    },
    async runAsync(step) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    },
    collectSettled(results) {
      for (const result of results) {
        if (result.status === "rejected") {
          errors.push(result.reason);
        }
      }
    },
    toError(aggregateMessage) {
      if (errors.length === 0) return undefined;
      if (errors.length === 1) return errors[0];
      return new AggregateError(errors, aggregateMessage);
    },
  };
}
