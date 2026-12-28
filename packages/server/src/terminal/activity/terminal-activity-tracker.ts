import type {
  TerminalActivityAttentionReason,
  TerminalActivityState,
} from "@getpaseo/protocol/terminal-activity";
import type { TerminalProgramStatus, TerminalProgramStatusState } from "../headless-terminal.js";

export interface TerminalActivitySnapshot {
  state: TerminalActivityState | null;
  attentionReason: TerminalActivityAttentionReason | null;
  changedAt: number;
}

type ActiveProgramStatusState = Exclude<TerminalProgramStatusState, "clear">;

const MAX_ACTIVE_CHILDREN = 256;

function recordBounded(set: Set<string>, id: string): void {
  if (set.has(id)) {
    return;
  }
  if (set.size >= MAX_ACTIVE_CHILDREN) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(id);
}

function deleteSubtree(set: Set<string>, id: string): void {
  const prefix = `${id}/`;
  for (const key of set) {
    if (key === id || key.startsWith(prefix)) {
      set.delete(key);
    }
  }
}

export class TerminalActivityTracker {
  // unknown != idle: a plain shell, or a terminal whose agent was killed, has no dot or rollup.
  private resolvedState: TerminalActivityState | null = null;
  private attentionReason: TerminalActivityAttentionReason | null = null;
  private changedAt = Date.now();
  private mainStatus: ActiveProgramStatusState | undefined = undefined;
  private readonly blockedChildren = new Set<string>();
  private readonly workingChildren = new Set<string>();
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

  applyProgramStatus(record: TerminalProgramStatus): void {
    if (record.state === "clear") {
      if (record.id === "") {
        this.clear();
        return;
      }
      deleteSubtree(this.blockedChildren, record.id);
      deleteSubtree(this.workingChildren, record.id);
      this.applyAggregatedProgramStatus(undefined, this.interruptedWorking);
      return;
    }

    const previousMain = this.mainStatus;
    const wasInterrupted = this.interruptedWorking;

    if (record.id === "") {
      this.mainStatus = record.state;
      if (record.state !== previousMain) {
        this.finishedAcknowledged = false;
      }
      this.interruptedWorking = false;
    } else {
      // Inactive child states (idle, done, error) cannot affect aggregation, so drop them
      // immediately while leaving any descendants untouched.
      if (record.state === "blocked") {
        this.workingChildren.delete(record.id);
        recordBounded(this.blockedChildren, record.id);
      } else if (record.state === "working") {
        this.blockedChildren.delete(record.id);
        recordBounded(this.workingChildren, record.id);
      } else {
        this.blockedChildren.delete(record.id);
        this.workingChildren.delete(record.id);
      }
    }

    this.applyAggregatedProgramStatus(previousMain, wasInterrupted);
  }

  clear(): void {
    this.mainStatus = undefined;
    this.blockedChildren.clear();
    this.workingChildren.clear();
    this.interruptedWorking = false;
    this.finishedAcknowledged = false;
    this.setState(null, null);
  }

  clearAttention(): boolean {
    if (!this.attentionReason) {
      return false;
    }
    if (
      this.attentionReason === "finished" &&
      (this.mainStatus === "done" || this.mainStatus === "error")
    ) {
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

  private applyAggregatedProgramStatus(
    previousMain: ActiveProgramStatusState | undefined,
    wasInterrupted: boolean,
  ): void {
    if (this.blockedChildren.size > 0 || this.mainStatus === "blocked") {
      this.setState("idle", "needs_input");
      return;
    }

    if (this.mainStatus === undefined) {
      if (this.workingChildren.size > 0) {
        this.setState("working", null);
        return;
      }
      this.setState(null, null);
      return;
    }

    switch (this.mainStatus) {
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
