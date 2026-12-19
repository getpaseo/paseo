import {
  TerminalStreamOpcode,
  parseTerminalReplayMetadata,
  type TerminalStreamFrame,
} from "@getpaseo/protocol/binary-frames/terminal-wire";

export type TerminalReplayEvent =
  | { type: "begin"; rows?: number; cols?: number; retainedHistoryLines?: number }
  | { type: "data"; data: Uint8Array }
  | { type: "end" };

export type TerminalStreamEvent = { terminalId: string; subscriptionId: string } & (
  | { type: "output"; data: Uint8Array }
  | { type: "replay"; replay: TerminalReplayEvent }
);

export class TerminalStreamRouter {
  /** Slot -> registration that suppressed its current chunked replay. */
  private readonly suppressedReplaysBySlot = new Map<
    number,
    { subscriptionId: string; terminalId: string; receive: (event: TerminalStreamEvent) => void }
  >();
  private readonly slots = new Map<
    number,
    Set<{
      subscriptionId: string;
      terminalId: string;
      receive: (event: TerminalStreamEvent) => void;
    }>
  >();
  private readonly listeners = new Set<(event: TerminalStreamEvent) => void>();

  /** Passive wire diagnostics. App state consumes the registration's callback. */
  onEvent(handler: (event: TerminalStreamEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  attach(
    subscriptionId: string,
    terminalId: string,
    slot: number,
    receive: (event: TerminalStreamEvent) => void,
  ): () => void {
    const registration = { subscriptionId, terminalId, receive };
    const registrations = this.slots.get(slot) ?? new Set();
    registrations.add(registration);
    this.slots.set(slot, registrations);
    return () => {
      if (this.suppressedReplaysBySlot.get(slot) === registration) {
        this.suppressedReplaysBySlot.delete(slot);
      }
      registrations.delete(registration);
      if (this.slots.get(slot) !== registrations) return;
      if (registrations.size === 0) this.slots.delete(slot);
    };
  }

  clearSlots(): void {
    this.slots.clear();
    this.suppressedReplaysBySlot.clear();
  }

  handleFrame(frame: TerminalStreamFrame): void {
    const registrations = this.slots.get(frame.slot);
    if (!registrations) return;
    for (const registration of registrations) {
      const identity = {
        subscriptionId: registration.subscriptionId,
        terminalId: registration.terminalId,
      };
      let event: TerminalStreamEvent;
      if (frame.opcode === TerminalStreamOpcode.Output)
        event = { ...identity, type: "output", data: frame.payload };
      else if (frame.opcode === TerminalStreamOpcode.Restore) {
        // COMPAT(terminalSingleRestore): added after v0.14.0; remove when ANSI host floor supports chunked replay after 2027-04-30.
        for (const replay of [
          { type: "begin" },
          { type: "data", data: frame.payload },
          { type: "end" },
        ] as TerminalReplayEvent[])
          this.deliver(registration.receive, { ...identity, type: "replay", replay });
        continue;
      } else if (frame.opcode === TerminalStreamOpcode.ReplayBegin) {
        let raw: unknown;
        try {
          raw = JSON.parse(new TextDecoder().decode(frame.payload));
        } catch {
          return;
        }
        const metadata = parseTerminalReplayMetadata(raw);
        if (!metadata) {
          // Drop the whole replay, not just its begin: consumers reset on
          // begin, so forwarding data/end without it would write restored
          // text over existing terminal state. Suppress until ReplayEnd.
          this.suppressedReplaysBySlot.set(frame.slot, registration);
          return;
        }
        this.suppressedReplaysBySlot.delete(frame.slot);
        event = { ...identity, type: "replay", replay: { type: "begin", ...metadata } };
      } else if (frame.opcode === TerminalStreamOpcode.ReplayData) {
        if (this.suppressedReplaysBySlot.has(frame.slot)) return;
        event = { ...identity, type: "replay", replay: { type: "data", data: frame.payload } };
      } else if (frame.opcode === TerminalStreamOpcode.ReplayEnd) {
        if (this.suppressedReplaysBySlot.delete(frame.slot)) {
          return;
        }
        event = { ...identity, type: "replay", replay: { type: "end" } };
      } else return;
      this.deliver(registration.receive, event);
    }
  }

  private deliver(receive: (event: TerminalStreamEvent) => void, event: TerminalStreamEvent): void {
    receive(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* Passive diagnostics cannot interrupt delivery. */
      }
    }
  }
}
