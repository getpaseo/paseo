export interface QueueRunContext {
  queued: boolean;
}

interface QueueStepInput {
  previous: Promise<void> | null;
  work: () => Promise<void>;
  onError: (error: unknown) => void;
}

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

  runOrEnqueue(work: (context: QueueRunContext) => void, onError: (error: unknown) => void): void {
    if (this.tail === null) {
      work({ queued: false });
      return;
    }
    this.enqueue(async () => {
      work({ queued: true });
    }, onError);
  }

  enqueue(work: () => Promise<void>, onError: (error: unknown) => void): void {
    const previous = this.tail;
    const step = this.runStep({ previous, work, onError });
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

  private async runStep(input: QueueStepInput): Promise<void> {
    try {
      await input.previous;
      await input.work();
    } catch (error: unknown) {
      input.onError(error);
    }
  }
}
