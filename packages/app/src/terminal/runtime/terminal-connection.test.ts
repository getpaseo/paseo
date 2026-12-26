import { describe, expect, it } from "vitest";
import {
  INITIAL_TERMINAL_CONNECTION,
  resolveTerminalConnectionView,
  updateTerminalConnection,
  type TerminalConnectionEvent,
} from "./terminal-connection";

const ID = "terminal-1";
const disconnected: TerminalConnectionEvent = { type: "disconnected" };
const released = stream({ terminalId: null, isAttaching: false, error: null });
const attaching = stream({ terminalId: ID, isAttaching: true, error: null });
const attached = stream({ terminalId: ID, isAttaching: false, error: null });
const failed = (error: string) => stream({ terminalId: ID, isAttaching: false, error });

function stream(
  status: Extract<TerminalConnectionEvent, { type: "stream" }>["stream"],
): TerminalConnectionEvent {
  return { type: "stream", stream: status };
}

function viewAfter(events: TerminalConnectionEvent[], isConnected = true) {
  const connection = events.reduce(updateTerminalConnection, INITIAL_TERMINAL_CONNECTION);
  return resolveTerminalConnectionView({ connection, isConnected });
}

describe("terminal connection", () => {
  it("shows a first attach as attaching and takes typing meanwhile", () => {
    expect(viewAfter([released, attaching])).toEqual({
      isReconnecting: false,
      isAttaching: true,
      acceptsInput: true,
      error: null,
    });
  });

  it("reconnects from the drop until an attach settles, without the attach overlay", () => {
    const reconnecting = {
      isReconnecting: true,
      isAttaching: false,
      acceptsInput: false,
      error: null,
    };
    const drop = [attaching, attached, released, disconnected];
    expect(viewAfter(drop, false)).toEqual(reconnecting);
    expect(viewAfter(drop)).toEqual(reconnecting);
    expect(viewAfter([...drop, attaching])).toEqual(reconnecting);
    expect(viewAfter([...drop, attaching, released, attaching])).toEqual(reconnecting);
    expect(viewAfter([...drop, attaching, attached])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: true,
      error: null,
    });
  });

  it("reconnects as soon as the host drops, before the stream reports anything", () => {
    expect(viewAfter([attaching, attached], false)).toMatchObject({
      isReconnecting: true,
      acceptsInput: false,
    });
    expect(viewAfter([attaching, failed("Connection closed")], false)).toMatchObject({
      isReconnecting: true,
      error: null,
    });
  });

  it("says nothing about a terminal that ended while the host was away", () => {
    const gone = [disconnected, attaching, failed("Terminal not found")];
    const silent = {
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      error: null,
    };
    expect(viewAfter(gone)).toEqual(silent);
    // Its tab can be left and shown again before it closes, which attaches once more.
    expect(viewAfter([...gone, released, attaching])).toEqual(silent);
    expect(viewAfter([...gone, attaching, failed("Terminal not found")])).toEqual(silent);
  });

  it("reports every other failure and keeps the view read-only", () => {
    expect(viewAfter([attaching, failed("Terminal not found")])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      error: "Terminal not found",
    });
    expect(viewAfter([disconnected, attaching, failed("Snapshot read failed")])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      error: "Snapshot read failed",
    });
    expect(viewAfter([attaching, attached, failed("Terminal exited")])).toEqual({
      isReconnecting: false,
      isAttaching: false,
      acceptsInput: false,
      error: "Terminal exited",
    });
  });
});
