function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * One gate per agent, closed from the moment a rewind is requested until it is over.
 * A prompt that arrives meanwhile waits, so it reaches the conversation the rewind leaves behind
 * and is not part of what the rewind removes.
 */
export class RewindGates {
  private readonly gates = new Map<string, Promise<void>>();

  async run<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    while (this.isClosed(agentId)) await this.waitUntilOpen(agentId);
    const opened = signal();
    this.gates.set(agentId, opened.promise);
    try {
      return await operation();
    } finally {
      this.gates.delete(agentId);
      opened.resolve();
    }
  }

  isClosed(agentId: string): boolean {
    return this.gates.has(agentId);
  }

  async waitUntilOpen(agentId: string): Promise<void> {
    for (let gate = this.gates.get(agentId); gate; gate = this.gates.get(agentId)) await gate;
  }
}
