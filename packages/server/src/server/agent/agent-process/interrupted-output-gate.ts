import type { AgentStreamEvent } from "../agent-sdk-types.js";

type SubagentEvent = Extract<AgentStreamEvent, { type: "provider_subagent" }>;
type BackgroundWorkEvent = Extract<AgentStreamEvent, { type: "background_work" }>;

/**
 * Decides which of a session's events reach its subscribers while it takes over a process.
 *
 * Replayed output rebuilds the adapter's state, and the daemon already recorded what it said, so
 * its events are dropped. Later events wait for the first subscriber, which only comes once the
 * session is registered. Running children and background work are reported again, because the
 * daemon keeps both in memory.
 */
export class InterruptedOutputGate {
  private phase: "open" | "replaying" | "holding" = "open";
  private held: AgentStreamEvent[] = [];
  private readonly children = new Map<string, SubagentEvent[]>();
  private backgroundWork: BackgroundWorkEvent | null = null;

  get replaying(): boolean {
    return this.phase === "replaying";
  }

  startReplay(): void {
    this.phase = "replaying";
  }

  /** The replayed output ended while `turnStarted` was under way, or between turns. */
  endReplay(turnStarted: Extract<AgentStreamEvent, { type: "turn_started" }> | null): void {
    this.phase = "holding";
    this.held = [
      ...(turnStarted ? [turnStarted] : []),
      ...[...this.children.values()].flat(),
      ...(this.backgroundWork ? [this.backgroundWork] : []),
    ];
    this.children.clear();
    this.backgroundWork = null;
  }

  /** True when the caller should deliver `event` now. */
  admit(event: AgentStreamEvent): boolean {
    if (this.phase === "open") return true;
    if (this.phase === "holding") this.held.push(event);
    else this.retain(event);
    return false;
  }

  /** Opens the gate and returns what it held, for the first subscriber. */
  release(): AgentStreamEvent[] {
    if (this.phase !== "holding") return [];
    this.phase = "open";
    const { held } = this;
    this.held = [];
    return held;
  }

  private retain(event: AgentStreamEvent): void {
    if (event.type === "background_work") {
      this.backgroundWork = event;
      return;
    }
    if (event.type !== "provider_subagent") return;
    const { event: update } = event;
    if (update.type === "remove") {
      this.children.delete(update.id);
    } else if (update.type === "upsert") {
      if (update.status !== undefined && update.status !== "running") {
        this.children.delete(update.id);
      } else if (update.status === "running" || this.children.has(update.id)) {
        this.children.set(update.id, [...(this.children.get(update.id) ?? []), event]);
      }
    }
  }
}
