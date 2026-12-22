import { WebSocket } from "ws";

/** Codes a socket reports for a close it never received; `close()` throws if asked to send one. */
const UNSENDABLE_CLOSE_CODES = new Set([1005, 1006, 1015]);

export function forwardClose(target: WebSocket, code: number, reason: Buffer): void {
  // Left alone, a socket still connecting would open with no peer to close it.
  if (target.readyState === WebSocket.CONNECTING) {
    target.terminate();
    return;
  }
  if (target.readyState !== WebSocket.OPEN) return;
  if (UNSENDABLE_CLOSE_CODES.has(code)) {
    target.terminate();
    return;
  }
  target.close(code, reason.toString());
}
