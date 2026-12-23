import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import type { ConnectionLinkImport, PasswordRequiredPairing } from "@/runtime/host-runtime";
import { isImportableConnectionLink } from "@/components/direct-connection-host";
import { uriHostLabel } from "./direct-connection";

/**
 * One visit to the QR scan screen. The camera reports every frame that shows
 * a code, so an attempt that ends (Cancel on the host confirmation, a closed
 * password prompt, or an error) stops scanning until the user taps scan again.
 * Without that, the code still in front of the camera starts a new attempt on
 * the next frame.
 */
export type PairScanState =
  | { status: "scanning" }
  | { status: "pairing" }
  | { status: "passwordRequired"; passwordRequired: PasswordRequiredPairing }
  /** The user declined the host, or closed the password prompt. */
  | { status: "stopped"; reason: "cancelled" }
  | { status: "stopped"; reason: "refused"; rejection: DaemonHelloRejection; hostName: string }
  | { status: "stopped"; reason: "failed"; error: string }
  | { status: "connected" };

export interface PairScanModel {
  getState: () => PairScanState;
  subscribe: (listener: () => void) => () => void;
  /** Data from a QR code the camera saw. Only a scanning session starts an attempt. */
  scan: (data: string) => void;
  /** The user asked to scan again after an attempt ended. */
  scanAgain: () => void;
  /** The user closed the password prompt, which ends the attempt. */
  closePassword: () => void;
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
    switch (outcome.status) {
      case "connected":
        publish({ status: "connected" });
        deps.onConnected(outcome.serverId);
        return;
      case "password_required": {
        const { link: passwordLink, pairing } = outcome;
        publish({ status: "passwordRequired", passwordRequired: { link: passwordLink, pairing } });
        return;
      }
      case "cancelled":
        publish({ status: "stopped", reason: "cancelled" });
        return;
      case "refused": {
        const { rejection } = outcome;
        const hostName = hostNameFromLink(link);
        publish({ status: "stopped", reason: "refused", rejection, hostName });
        return;
      }
      case "failed": {
        const { error } = outcome;
        const message = error instanceof Error ? error.message : String(error);
        publish({ status: "stopped", reason: "failed", error: message });
        return;
      }
      default:
        outcome satisfies never;
    }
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
    closePassword() {
      if (state.status !== "passwordRequired") return;
      publish({ status: "stopped", reason: "cancelled" });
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

function hostNameFromLink(link: string): string {
  return uriHostLabel(link) ?? "host";
}
