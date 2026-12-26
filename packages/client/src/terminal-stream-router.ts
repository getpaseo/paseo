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

/**
 * The payload-carrying union every wire event is built from. It keeps
 * discriminants and required payloads attached per variant, so `{ type:
 * "output" }` without `data` does not typecheck — the compiler requirement
 * this file previously lost through `Omit` on the intersection.
 */
export type EventBody =
  | { type: "output"; data: Uint8Array }
  | { type: "replay"; replay: TerminalReplayEvent };

export type TerminalStreamEvent = { terminalId: string; subscriptionId: string } & EventBody;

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

    // The single registration loop: identity is built once here and every
    // opcode delivers through it, so listener selection or identity shape
    // changes in exactly one place. Each opcode supplies its event sequence
    // directly (one event for chunked opcodes, three for Restore); no
    // builder needs the identity, so the spread needs no assertion and
    // `deliver` receives a checked TerminalStreamEvent.
    const dispatch = (events: readonly EventBody[]) => {
      for (const registration of state.registrations) {
        const identity = {
          subscriptionId: registration.subscriptionId,
          terminalId: registration.terminalId,
        };
        for (const event of events) {
          this.deliver(registration.receive, { ...identity, ...event });
        }
      }
    };

    // Decide once per frame, before dispatching to any registration, so all
    // listeners on the slot see the same suppression outcome.
    if (frame.opcode === TerminalStreamOpcode.Output) {
      dispatch([{ type: "output", data: frame.payload }]);
    } else if (frame.opcode === TerminalStreamOpcode.Restore) {
      // COMPAT(terminalSingleRestore): added after v0.14.0; remove when ANSI host floor supports chunked replay after 2027-04-30.
      // Restore is self-contained: its synthetic begin performs the reset, so
      // it neither consults nor changes the chunked-replay suppression flag.
      // The three legacy events are decided once and delivered through the
      // shared dispatch loop, so older daemons cannot drift in identity or
      // ordering from the chunked path.
      const legacyReplay: readonly EventBody[] = [
        { type: "replay", replay: { type: "begin" } },
        { type: "replay", replay: { type: "data", data: frame.payload } },
        { type: "replay", replay: { type: "end" } },
      ];
      dispatch(legacyReplay);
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
      dispatch([{ type: "replay", replay: { type: "begin", ...metadata } }]);
    } else if (frame.opcode === TerminalStreamOpcode.ReplayData) {
      if (state.suppressed) return;
      dispatch([{ type: "replay", replay: { type: "data", data: frame.payload } }]);
    } else if (frame.opcode === TerminalStreamOpcode.ReplayEnd) {
      if (state.suppressed) {
        state.suppressed = false;
        return;
      }
      dispatch([{ type: "replay", replay: { type: "end" } }]);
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
