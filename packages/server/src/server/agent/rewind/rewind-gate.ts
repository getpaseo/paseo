export interface RewindGate {
  /** The rewind owns the agent's foreground run: nothing else may start or cancel one. */
  holdRun(): void;
  releaseRun(): void;
}

interface GateState {
  opened: Promise<void>;
  run: { released: Promise<void>; release: () => void } | null;
}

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
 *
 * Holding the run is separate because settling an unreported rewind reloads the agent, and a
 * reload cancels the agent's run: it must not wait for the rewind it belongs to.
 */
export class RewindGates {
  private readonly gates = new Map<string, GateState>();

  /** Starts `operation` without yielding when no other rewind of the agent is underway. */
  async run<T>(agentId: string, operation: (gate: RewindGate) => Promise<T>): Promise<T> {
    while (this.gates.has(agentId)) await this.waitUntilOpen(agentId);
    const opened = signal();
    const state: GateState = { opened: opened.promise, run: null };
    this.gates.set(agentId, state);
    const releaseRun = () => {
      const held = state.run;
      state.run = null;
      held?.release();
    };
    try {
      return await operation({
        holdRun: () => {
          if (state.run) return;
          const released = signal();
          state.run = { released: released.promise, release: released.resolve };
        },
        releaseRun,
      });
    } finally {
      releaseRun();
      this.gates.delete(agentId);
      opened.resolve();
    }
  }

  isClosed(agentId: string): boolean {
    return this.gates.has(agentId);
  }

  holdsRun(agentId: string): boolean {
    return Boolean(this.gates.get(agentId)?.run);
  }

  async waitUntilOpen(agentId: string): Promise<void> {
    for (let gate = this.gates.get(agentId); gate; gate = this.gates.get(agentId)) {
      await gate.opened;
    }
  }

  async waitUntilRunReleased(agentId: string): Promise<void> {
    for (let run = this.gates.get(agentId)?.run; run; run = this.gates.get(agentId)?.run) {
      await run.released;
    }
  }
}
