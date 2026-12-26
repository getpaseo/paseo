import type { AgentProvider } from "./agent-sdk-types.js";

/** How long subscribers wait for a sign-in command before they hear a status without it. */
export const SIGN_IN_COMMAND_HOLD_MS = 500;

export interface FirstStatusHoldOptions {
  /** The reads still under way among `providers`. A provider that is gone has none. */
  reads: (providers: Iterable<AgentProvider>) => Promise<void>[];
  /** Tell subscribers what they were kept from, naming every provider that was held. */
  release: (providers: AgentProvider[]) => void;
}

/**
 * Keeps the first status after a change from subscribers until it is complete: one sent without the
 * sign-in command takes the command off screen, and the next one puts it back. Only subscribers
 * wait; the snapshot changes at once.
 */
export class FirstStatusHold {
  private held: { deadline: NodeJS.Timeout; providers: Set<AgentProvider> } | undefined;

  constructor(private readonly options: FirstStatusHoldOptions) {}

  /** Whether subscribers have to wait. */
  get holding(): boolean {
    return this.held !== undefined;
  }

  /**
   * Call before publishing a change to `providers`. Holds while any of them is being read. Providers
   * that join a running hold are released with it, by the deadline it already has.
   */
  hold(providers: readonly AgentProvider[]): void {
    if (!this.held) {
      if (this.options.reads(providers).length === 0) return;
      this.held = {
        deadline: setTimeout(() => this.release(), SIGN_IN_COMMAND_HOLD_MS).unref(),
        providers: new Set(),
      };
    }
    for (const provider of providers) this.held.providers.add(provider);
    void this.releaseWhenRead();
  }

  /** Forget the hold without telling anyone: there is nobody left to tell. */
  drop(): void {
    clearTimeout(this.held?.deadline);
    this.held = undefined;
  }

  /** Never releases within the caller's own turn, so what followed `hold` is published by then. */
  private async releaseWhenRead(): Promise<void> {
    await Promise.all(this.options.reads(this.held?.providers ?? []));
    if (!this.held) return;
    if (this.options.reads(this.held.providers).length > 0) return this.releaseWhenRead();
    this.release();
  }

  private release(): void {
    const held = this.held;
    if (!held) return;
    this.drop();
    this.options.release([...held.providers]);
  }
}
