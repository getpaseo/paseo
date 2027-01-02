/**
 * Subscribes to browser/Electron `online` events to wake backed-off sockets
 * and verify connected ones without dropping healthy connections.
 */
export function subscribeToNetworkRecovery(onRecovery: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  window.addEventListener("online", onRecovery);
  return () => {
    window.removeEventListener("online", onRecovery);
  };
}
