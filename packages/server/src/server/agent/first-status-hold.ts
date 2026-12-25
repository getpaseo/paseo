import type { AgentProvider } from "./agent-sdk-types.js";

/** How long subscribers wait for a sign-in command before they hear a status without it. */
export const SIGN_IN_COMMAND_HOLD_MS = 500;

export interface FirstStatusHoldOptions {
  /** The reads still under way among `providers`. A provider that is gone has none. */
  reads: (providers: Iterable<AgentProvider>) => Promise<void>[];
  /** Tell subscribers what they were kept from, naming the providers invalidated meanwhile. */
  release: (invalidated: AgentProvider[] | undefined) => void;
}

/**
 * Keeps the first status after a change from subscribers until it is complete: one sent without the
 * sign-in command takes the command off screen, and the next one puts it back. Only subscribers
 * wait; the snapshot changes at once.
 */
export class FirstStatusHold {
  private held: { deadline: NodeJS.Timeout; invalidated: Set<AgentProvider> } | undefined;

  constructor(private readonly options: FirstStatusHoldOptions) {}

  /** Hold if `providers` have reads under way. A hold already running keeps its deadline. */
  open(providers: readonly AgentProvider[]): void {
    if (this.held || this.options.reads(providers).length === 0) return;
    this.held = {
      deadline: setTimeout(() => this.release(), SIGN_IN_COMMAND_HOLD_MS).unref(),
      invalidated: new Set(),
    };
  }

  /** Whether a notification has to wait; what it invalidates is named on release. */
  keeps(invalidated: readonly AgentProvider[] = []): boolean {
    if (!this.held) return false;
    for (const provider of invalidated) this.held.invalidated.add(provider);
    return true;
  }

  /** Release as soon as nothing it holds for is still being read. */
  releaseWhenRead(): void {
    if (!this.held) return;
    const reads = this.options.reads(this.held.invalidated);
    if (reads.length === 0) return this.release();
    void Promise.all(reads).then(() => this.releaseWhenRead());
  }

  /** Forget the hold without telling anyone: there is nobody left to tell. */
  drop(): void {
    clearTimeout(this.held?.deadline);
    this.held = undefined;
  }

  private release(): void {
    const invalidated = this.held?.invalidated;
    if (!invalidated) return;
    this.drop();
    this.options.release(invalidated.size > 0 ? [...invalidated] : undefined);
  }
}
