import type { AgentStreamEvent } from "./agent-sdk-types.js";

export interface ComposerSuggestion {
  text: string;
  sourceTurnId: string;
}

/** Ephemeral native suggestions; never enter the timeline or start a foreground turn. */
export class NativeComposerSuggestions {
  private listeners = new Set<(suggestion: ComposerSuggestion | null) => void>();
  private generation = 0;
  private completedTurnId: string | null = null;
  private closed = false;

  constructor(
    private readonly options: {
      enabledChanged?: (enabled: boolean) => void;
      sample?: (turnId: string) => Promise<string | null>;
    } = {},
  ) {}

  get enabled(): boolean {
    return !this.closed && this.listeners.size > 0;
  }

  subscribe(listener: (suggestion: ComposerSuggestion | null) => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.options.enabledChanged?.(true);
    return () => {
      if (!this.listeners.delete(listener) || this.listeners.size > 0) return;
      this.clear();
      this.options.enabledChanged?.(false);
    };
  }

  clear(): void {
    this.generation++;
    this.completedTurnId = null;
    for (const listener of this.listeners) listener(null);
  }

  observe(event: AgentStreamEvent): void {
    if (
      event.type === "turn_started" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      this.clear();
    } else if (event.type === "turn_completed" && this.enabled && event.turnId) {
      if (this.completedTurnId === event.turnId) return;
      this.completedTurnId = event.turnId;
      const generation = ++this.generation;
      if (this.options.sample) {
        void this.options
          .sample(event.turnId)
          .then((text) => {
            if (generation === this.generation) this.accept(text);
            return undefined;
          })
          .catch(() => {});
      }
    }
  }

  accept(value: string | null): void {
    const text = value?.trim();
    if (
      !this.enabled ||
      !this.completedTurnId ||
      !text ||
      text === "NO_PREDICTION" ||
      text.length > 1000
    )
      return;
    const suggestion = { text, sourceTurnId: this.completedTurnId };
    for (const listener of this.listeners) listener(suggestion);
  }

  close(): void {
    this.clear();
    if (this.enabled) this.options.enabledChanged?.(false);
    this.closed = true;
    this.listeners.clear();
  }
}
