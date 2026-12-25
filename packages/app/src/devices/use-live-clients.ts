import { useEffect, useMemo, useState } from "react";
import type { DaemonClientsSnapshot } from "@getpaseo/protocol/daemon-clients";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { canManageAccess } from "./can-manage-access";
import type { LiveClients } from "./live-clients";

type ConnectedClientsLoadState =
  | { status: "loading" }
  | { status: "ready"; snapshot: DaemonClientsSnapshot }
  | { status: "error"; message: string };

function useConnectedClients(serverId: string, enabled: boolean): ConnectedClientsLoadState {
  const client = useHostRuntimeClient(serverId);
  const [state, setState] = useState<ConnectedClientsLoadState>({ status: "loading" });

  useEffect(() => {
    if (!enabled || !client) {
      setState({ status: "loading" });
      return;
    }
    let active = true;
    const observation = client.observeConnectedClients();
    const apply = (snapshot: DaemonClientsSnapshot) => {
      if (active) setState({ status: "ready", snapshot });
    };
    const unsubscribe = observation.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "daemon.clients.changed") {
          apply({
            sessions: message.payload.sessions,
          });
        }
      },
      error: (err) => {
        if (!active) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      },
    });
    void observation.ready.then(apply).catch((err: unknown) => {
      if (!active) return;
      setState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    });

    return () => {
      active = false;
      unsubscribe();
      void observation.release();
    };
  }, [client, enabled]);

  return state;
}

/** The host's live sessions, kept current while mounted and `enabled`. */
export function useLiveClients(serverId: string, enabled = true): LiveClients {
  const isOnline = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const hasServerInfo = serverInfo !== null;
  // COMPAT(connectedClients): added in v0.19.0, remove gate after 2027-06-01.
  const supported = serverInfo?.features?.connectedClients === true;
  const allowed = canManageAccess(serverInfo?.permissions);
  const state = useConnectedClients(serverId, enabled && isOnline && supported && allowed);
  return useMemo(() => {
    if (!hasServerInfo) return { status: "loading" };
    if (!supported) return { status: "unavailable", reason: "unsupported" };
    if (!allowed) return { status: "unavailable", reason: "forbidden" };
    if (state.status === "ready") return { status: "ready", sessions: state.snapshot.sessions };
    return state;
  }, [allowed, hasServerInfo, state, supported]);
}
