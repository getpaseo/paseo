import type {
  TerminalActivityAttentionReason,
  TerminalActivityState,
} from "@getpaseo/protocol/terminal-activity";
import type { GhosttyVtProgramStatusState } from "../ghostty-vt/index.js";

export interface TerminalActivitySnapshot {
  state: TerminalActivityState | null;
  attentionReason: TerminalActivityAttentionReason | null;
  changedAt: number;
}

export interface ProgramStatusRecord {
  id: string;
  state: GhosttyVtProgramStatusState;
}

type ActiveProgramStatusState = Exclude<GhosttyVtProgramStatusState, "clear">;

export class TerminalActivityTracker {
  // unknown != idle: a plain shell, or a terminal whose agent was killed, has no dot or rollup.
  private resolvedState: TerminalActivityState | null = null;
  private attentionReason: TerminalActivityAttentionReason | null = null;
  private changedAt = Date.now();
  private readonly programStatusRecords = new Map<string, ActiveProgramStatusState>();
  private interruptedWorking = false;
  private finishedAcknowledged = false;

  private readonly changeListeners = new Set<
    (snapshot: TerminalActivitySnapshot, previous: TerminalActivitySnapshot) => void
  >();

  set(state: TerminalActivityState): void {
    if (state === "idle" && this.resolvedState === "working") {
      this.setState("idle", "finished");
      return;
    }

    if (state === "idle" && this.attentionReason === "finished") {
      return;
    }

    this.setState(
      state === "attention" ? "idle" : state,
      state === "attention" ? "needs_input" : null,
    );
  }

  applyProgramStatus(record: ProgramStatusRecord): void {
    if (record.state === "clear") {
      if (record.id === "") {
        this.clear();
        return;
      }
      this.deleteProgramStatusSubtree(record.id);
      this.applyAggregatedProgramStatus(undefined, this.interruptedWorking);
      return;
    }

    const previousMain = this.programStatusRecords.get("");
    const wasInterrupted = this.interruptedWorking;
    this.programStatusRecords.set(record.id, record.state);

    if (record.id === "") {
      if (record.state !== previousMain) {
        this.finishedAcknowledged = false;
      }
      this.interruptedWorking = false;
    }

    this.applyAggregatedProgramStatus(previousMain, wasInterrupted);
  }

  clear(): void {
    this.programStatusRecords.clear();
    this.interruptedWorking = false;
    this.finishedAcknowledged = false;
    this.setState(null, null);
  }

  clearAttention(): boolean {
    if (!this.attentionReason) {
      return false;
    }
    const mainState = this.programStatusRecords.get("");
    if (this.attentionReason === "finished" && (mainState === "done" || mainState === "error")) {
      this.finishedAcknowledged = true;
    }
    this.setState("idle", null);
    return true;
  }

  interrupt(): void {
    if (this.resolvedState !== "working") {
      return;
    }
    this.interruptedWorking = true;
    this.setState(null, null);
  }

  private deleteProgramStatusSubtree(id: string): void {
    const prefix = `${id}/`;
    for (const key of this.programStatusRecords.keys()) {
      if (key === id || key.startsWith(prefix)) {
        this.programStatusRecords.delete(key);
      }
    }
  }

  private hasRecordInState(target: ActiveProgramStatusState): boolean {
    for (const state of this.programStatusRecords.values()) {
      if (state === target) {
        return true;
      }
    }
    return false;
  }

  private applyAggregatedProgramStatus(
    previousMain: ActiveProgramStatusState | undefined,
    wasInterrupted: boolean,
  ): void {
    if (this.hasRecordInState("blocked")) {
      this.setState("idle", "needs_input");
      return;
    }

    const mainState = this.programStatusRecords.get("");
    if (mainState === undefined) {
      if (this.hasRecordInState("working")) {
        this.setState("working", null);
        return;
      }
      this.setState(null, null);
      return;
    }

    switch (mainState) {
      case "working":
        if (this.interruptedWorking) {
          this.setState(null, null);
          return;
        }
        this.setState("working", null);
        return;
      case "done":
      case "error":
        if (this.finishedAcknowledged) {
          this.setState("idle", null);
          return;
        }
        this.setState("idle", "finished");
        return;
      case "idle":
        // OpenCode 2 emits working -> idle without done unless an experiment is enabled.
        if (previousMain === "working" && !wasInterrupted) {
          this.setState("idle", "finished");
          return;
        }
        // Codex emits done -> idle as soon as the user types; preserve an unseen finished mark.
        if (this.attentionReason === "finished") {
          return;
        }
        this.setState("idle", null);
        return;
    }
  }

  private setState(
    state: TerminalActivityState | null,
    attentionReason: TerminalActivityAttentionReason | null,
  ): void {
    if (state === this.resolvedState && attentionReason === this.attentionReason) {
      return;
    }

    const previous = this.getSnapshot();
    this.resolvedState = state;
    this.attentionReason = attentionReason;
    this.changedAt = Date.now();

    const snapshot = this.getSnapshot();
    for (const listener of Array.from(this.changeListeners)) {
      listener(snapshot, previous);
    }
  }

  onChange(
    listener: (snapshot: TerminalActivitySnapshot, previous: TerminalActivitySnapshot) => void,
  ): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  getSnapshot(): TerminalActivitySnapshot {
    return {
      state: this.resolvedState,
      attentionReason: this.attentionReason,
      changedAt: this.changedAt,
    };
  }

  dispose(): void {
    this.changeListeners.clear();
  }
}
