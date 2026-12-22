import type { ConnectionLinkImport, PairingResume } from "@/runtime/host-runtime";
import { isImportableConnectionLink } from "@/components/direct-connection-host";

/**
 * One visit to the QR scan screen. The camera reports every frame that shows
 * a code, so an attempt that ends (Cancel on the host confirmation, a code for
 * another host, or a closed pairing sheet) stops scanning until the user taps scan again.
 * Without that, the code still in front of the camera starts a new attempt on
 * the next frame.
 */
export type PairScanState =
  | { status: "scanning" }
  | { status: "pairing" }
  /** The code's link did not connect, and the pairing sheet is open on it. */
  | { status: "unpaired"; resume: PairingResume }
  | {
      status: "stopped";
      /** The code names another host than the scan is scoped to. */
      wrongHost?: { serverId: string | null };
    }
  | { status: "connected" };

export interface PairScanModel {
  getState: () => PairScanState;
  subscribe: (listener: () => void) => () => void;
  /** Data from a QR code the camera saw. Only a scanning session starts an attempt. */
  scan: (data: string) => void;
  /** The user asked to scan again after an attempt ended. */
  scanAgain: () => void;
  /** The user closed the pairing sheet, which ends the attempt. */
  closeSheet: () => void;
  close: () => void;
}

export interface PairScanDependencies {
  importConnectionLink: (link: string) => Promise<ConnectionLinkImport>;
  onConnected: (serverId: string) => void;
}

export function openPairScan(deps: PairScanDependencies): PairScanModel {
  let state: PairScanState = { status: "scanning" };
  let closed = false;
  const listeners = new Set<() => void>();

  function publish(next: PairScanState): void {
    if (closed) return;
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  async function pair(link: string): Promise<void> {
    publish({ status: "pairing" });
    const outcome = await deps.importConnectionLink(link);
    if (closed) return;
    if (outcome.status === "connected") {
      publish({ status: "connected" });
      deps.onConnected(outcome.serverId);
      return;
    }
    if (outcome.status === "unpaired") {
      publish({ status: "unpaired", resume: outcome.resume });
      return;
    }
    if (outcome.status === "wrong_host") {
      publish({ status: "stopped", wrongHost: { serverId: outcome.serverId } });
      return;
    }
    publish({ status: "stopped" });
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    scan(data) {
      if (state.status !== "scanning") return;
      const link = pairingLinkFromScan(data);
      if (!link) return;
      void pair(link);
    },
    scanAgain() {
      if (state.status !== "stopped") return;
      publish({ status: "scanning" });
    },
    closeSheet() {
      if (state.status !== "unpaired") return;
      publish({ status: "stopped" });
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}

function pairingLinkFromScan(data: string): string | null {
  const raw = data.trim();
  return isImportableConnectionLink(raw) ? raw : null;
}
