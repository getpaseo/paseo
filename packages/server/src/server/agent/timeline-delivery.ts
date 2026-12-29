interface Rewindable {
  rewind(retireFromSeq: number): void;
}

/** State derived from committed events, scoped to one timeline and independent of sessions. */
export class TimelineDeliveryHistory {
  private readonly states = new Set<Rewindable>();

  state<T extends Rewindable>(State: new () => T): T {
    for (const existing of this.states) {
      if (existing instanceof State) return existing;
    }
    const state = new State();
    this.states.add(state);
    return state;
  }

  rewind(retireFromSeq: number): void {
    for (const state of this.states) state.rewind(retireFromSeq);
  }
}

/** Return null to suppress a duplicate or a callback to run after the write commits. */
export type TimelineDelivery = (
  history: TimelineDeliveryHistory,
) => ((seq?: number) => void) | null;
