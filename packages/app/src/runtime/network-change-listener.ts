/**
 * Subscribes to OS/browser network recovery signals.
 * Mobile default is a no-op until a native network-change source is wired.
 */
export function subscribeToNetworkRecovery(_onRecovery: () => void): () => void {
  return () => {};
}
