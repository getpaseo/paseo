import { DeviceEventEmitter } from "react-native";

export const NETWORK_RECOVERY_EVENT = "networkDidChange";
export const NETWORK_RECOVERY_SETTLE_MS = 500;

/**
 * Subscribes to GPUI native `networkDidChange` events (OS interface changes and system wake),
 * coalescing rapid bursts behind a single settle timer before triggering recovery.
 */
export function subscribeToNetworkRecovery(onRecovery: () => void): () => void {
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const subscription = DeviceEventEmitter.addListener(NETWORK_RECOVERY_EVENT, () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
    }
    settleTimer = setTimeout(() => {
      settleTimer = null;
      onRecovery();
    }, NETWORK_RECOVERY_SETTLE_MS);
  });
  return () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    subscription.remove();
  };
}
