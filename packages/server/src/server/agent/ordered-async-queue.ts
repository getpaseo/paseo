/**
 * Runs synchronous work immediately when idle and chains asynchronous work in strict FIFO order.
 * Subsequent synchronous calls automatically queue behind in-flight async work until the tail
 * settles, so event streams preserve exact arrival order without blocking state updates.
 */
export class OrderedAsyncQueue {
  private tail: Promise<void> | null = null;

  get isPending(): boolean {
    return this.tail !== null;
  }

  runOrEnqueue(work: () => void, onError: (error: unknown) => void): void {
    if (this.tail === null) {
      work();
      return;
    }
    this.enqueue(async () => {
      work();
    }, onError);
  }

  enqueue(work: () => Promise<void>, onError: (error: unknown) => void): void {
    const previous = this.tail;
    const step = this.runStep(previous, work, onError);
    this.tail = step;
    void step.finally(() => {
      if (this.tail === step) this.tail = null;
    });
  }

  async drain(): Promise<void> {
    while (this.tail) {
      await this.tail;
    }
  }

  private async runStep(
    previous: Promise<void> | null,
    work: () => Promise<void>,
    onError: (error: unknown) => void,
  ): Promise<void> {
    try {
      await previous;
      await work();
    } catch (error: unknown) {
      onError(error);
    }
  }
}
