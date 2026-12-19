import {
  TerminalStreamOpcode,
  parseTerminalReplayMetadata,
  type TerminalReplayMetadata,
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

interface Registration {
  subscriptionId: string;
  terminalId: string;
  receive: (event: TerminalStreamEvent) => void;
}

/**
 * One state per slot: the listener set and the replay-suppression flag live
 * and die together, so detaching one listener can never desync suppression
 * from the listeners that remain on the slot.
 */
interface SlotState {
  registrations: Set<Registration>;
  suppressed: boolean;
}

/**
 * Decode a ReplayBegin payload once. Malformed JSON and invalid metadata
 * (including dimensions over the cap) take the same rejection path: both
 * return null, and the caller suppresses the replay either way.
 */
function decodeReplayBegin(payload: Uint8Array): TerminalReplayMetadata | null {
  try {
    return parseTerminalReplayMetadata(JSON.parse(new TextDecoder().decode(payload)));
  } catch {
    return null;
  }
}

export class TerminalStreamRouter {
  private readonly slots = new Map<number, SlotState>();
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
    const registration: Registration = { subscriptionId, terminalId, receive };
    const state = this.slots.get(slot) ?? {
      registrations: new Set<Registration>(),
      suppressed: false,
    };
    state.registrations.add(registration);
    this.slots.set(slot, state);
    return () => {
      // Detach removes only this registration, never `suppressed` directly:
      // a surviving listener on the slot must keep the flag. When the last
      // registration leaves, the whole entry goes — slot reuse then starts
      // clean instead of inheriting a previous stream's suppression. The
      // identity check protects a rebound slot (after clearSlots) from a
      // stale disposer deleting the new state.
      state.registrations.delete(registration);
      if (state.registrations.size === 0 && this.slots.get(slot) === state) {
        this.slots.delete(slot);
      }
    };
  }

  clearSlots(): void {
    this.slots.clear();
  }

  handleFrame(frame: TerminalStreamFrame): void {
    const state = this.slots.get(frame.slot);
    if (!state) return;

    const dispatch = (build: (identity: Omit<Registration, "receive">) => TerminalStreamEvent) => {
      for (const registration of state.registrations) {
        this.deliver(
          registration.receive,
          build({
            subscriptionId: registration.subscriptionId,
            terminalId: registration.terminalId,
          }),
        );
      }
    };

    // Decide once per frame, before dispatching to any registration, so all
    // listeners on the slot see the same suppression outcome.
    if (frame.opcode === TerminalStreamOpcode.Output) {
      dispatch((identity) => ({ ...identity, type: "output", data: frame.payload }));
    } else if (frame.opcode === TerminalStreamOpcode.Restore) {
      // COMPAT(terminalSingleRestore): added after v0.14.0; remove when ANSI host floor supports chunked replay after 2027-04-30.
      // Restore is self-contained: its synthetic begin performs the reset, so
      // it neither consults nor changes the chunked-replay suppression flag.
      // The three legacy events are decided once, then delivered to each
      // registration in order — the same single loop every other opcode uses,
      // so listener identity and ordering cannot drift between paths.
      const legacyReplay = [
        { type: "begin" },
        { type: "data", data: frame.payload },
        { type: "end" },
      ] as TerminalReplayEvent[];
      for (const registration of state.registrations) {
        for (const replay of legacyReplay)
          this.deliver(registration.receive, {
            subscriptionId: registration.subscriptionId,
            terminalId: registration.terminalId,
            type: "replay",
            replay,
          });
      }
    } else if (frame.opcode === TerminalStreamOpcode.ReplayBegin) {
      const metadata = decodeReplayBegin(frame.payload);
      if (!metadata) {
        // Drop the whole replay, not just its begin: consumers reset on
        // begin, so forwarding data/end without it would write restored
        // text over existing terminal state. Suppress until ReplayEnd.
        state.suppressed = true;
        return;
      }
      state.suppressed = false;
      dispatch((identity) => ({
        ...identity,
        type: "replay",
        replay: { type: "begin", ...metadata },
      }));
    } else if (frame.opcode === TerminalStreamOpcode.ReplayData) {
      if (state.suppressed) return;
      dispatch((identity) => ({
        ...identity,
        type: "replay",
        replay: { type: "data", data: frame.payload },
      }));
    } else if (frame.opcode === TerminalStreamOpcode.ReplayEnd) {
      if (state.suppressed) {
        state.suppressed = false;
        return;
      }
      dispatch((identity) => ({ ...identity, type: "replay", replay: { type: "end" } }));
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
