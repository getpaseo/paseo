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
      // Detach removes only this registration. It must not touch `suppressed`:
      // the flag belongs to the slot, so it outlives any single listener and
      // is resolved only by a ReplayBegin/ReplayEnd or by clearSlots()
      // dropping the whole slot state. (If this state was already orphaned
      // by clearSlots, the delete above no-ops on the orphan and must not
      // disturb the rebound slot.)
      state.registrations.delete(registration);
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
      for (const registration of state.registrations) {
        const identity = {
          subscriptionId: registration.subscriptionId,
          terminalId: registration.terminalId,
        };
        for (const replay of [
          { type: "begin" },
          { type: "data", data: frame.payload },
          { type: "end" },
        ] as TerminalReplayEvent[])
          this.deliver(registration.receive, { ...identity, type: "replay", replay });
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
