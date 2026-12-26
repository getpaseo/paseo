import { startDaemonBridge, type DaemonBridge } from "./daemon-bridge.js";

export interface HeldDaemonBridge extends DaemonBridge {
  /** Resolves once the daemon has sent the frame being held. */
  held: Promise<void>;
  /** Delivers what was held to whoever is still listening, and holds nothing from then on. */
  release: () => void;
}

/** Which daemon frame to stop at. */
export type HeldFrame = "hello.challenge" | "server_info";

/**
 * A daemon whose answer is slow: it forwards every frame, then holds back one of the daemon's and
 * all that follow it. By `server_info` the daemon has admitted the client, so it has redeemed any
 * invitation; by `hello.challenge` it has not.
 */
export async function startHeldDaemonBridge(
  daemonPort: number,
  stopAt: HeldFrame,
): Promise<HeldDaemonBridge> {
  let markHeld = () => {};
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const waiting: (() => void)[] = [];
  let released = false;

  const bridge = await startDaemonBridge(daemonPort, () => {
    let holding = false;
    return {
      fromDaemon: (frame, isBinary, send) => {
        holding ||= !isBinary && frameName(frame.toString()) === stopAt;
        if (released || !holding) return send(frame);
        waiting.push(() => send(frame));
        markHeld();
      },
    };
  });

  return {
    ...bridge,
    held,
    release: () => {
      released = true;
      for (const deliver of waiting.splice(0)) deliver();
    },
  };
}

function frameName(frame: string): string | undefined {
  const message = JSON.parse(frame);
  return message.message?.payload?.status ?? message.type;
}
