import { useEffect, useMemo, useRef, useState } from "react";
import type { DaemonClientsSnapshot } from "@getpaseo/protocol/daemon-clients";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { canManageAccess } from "./can-manage-access";
import type { LiveClients } from "./live-clients";

type ConnectedClientsLoadState =
  | { status: "loading" }
  | { status: "ready"; snapshot: DaemonClientsSnapshot }
  | { status: "error"; message: string };

interface TaggedClientsLoadState {
  serverId: string;
  load: ConnectedClientsLoadState;
}

const LOADING_STATE: ConnectedClientsLoadState = { status: "loading" };

function useConnectedClients(
  serverId: string,
  { enabled, includeInternal }: { enabled: boolean; includeInternal: boolean },
): ConnectedClientsLoadState {
  const client = useHostRuntimeClient(serverId);
  const [state, setState] = useState<TaggedClientsLoadState>(() => ({
    serverId,
    load: LOADING_STATE,
  }));

  useEffect(() => {
    if (!enabled || !client) {
      setState({ serverId, load: LOADING_STATE });
      return;
    }
    let active = true;
    setState({ serverId, load: LOADING_STATE });
    const observation = client.observeConnectedClients({ includeInternal });
    const apply = (snapshot: DaemonClientsSnapshot) => {
      if (active) setState({ serverId, load: { status: "ready", snapshot } });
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
          serverId,
          load: {
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      },
    });
    void observation.ready.then(apply).catch((err: unknown) => {
      if (!active) return;
      setState({
        serverId,
        load: {
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    });

    return () => {
      active = false;
      unsubscribe();
      void observation.release();
    };
  }, [client, enabled, includeInternal, serverId]);

  return state.serverId === serverId ? state.load : LOADING_STATE;
}

/**
 * The host's live sessions as a page lists them, kept current while mounted. The host leaves out
 * its command line, MCP and plugin connections.
 */
export function useLiveClients(serverId: string): LiveClients {
  return useSessions(serverId, { enabled: true, includeInternal: false });
}

/**
 * Every live session, kept current while mounted and `enabled`. What a change disconnects is worked
 * out from this one, because the host closes the sessions a page does not list too.
 */
export function useEveryConnection(serverId: string, enabled = true): LiveClients {
  return useSessions(serverId, { enabled, includeInternal: true });
}

function useSessions(
  serverId: string,
  { enabled, includeInternal }: { enabled: boolean; includeInternal: boolean },
): LiveClients {
  const isOnline = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const hasServerInfo = serverInfo !== null;
  // COMPAT(connectedClients): added in v0.19.0, remove gate after 2027-06-01.
  const supported = serverInfo?.features?.connectedClients === true;
  const allowed = canManageAccess(serverInfo?.permissions);
  const state = useConnectedClients(serverId, {
    enabled: enabled && isOnline && supported && allowed,
    includeInternal,
  });
  const live = useMemo<LiveClients>(() => {
    if (!enabled || !hasServerInfo) return { status: "loading" };
    if (!supported) return { status: "unavailable", reason: "unsupported" };
    if (!allowed) return { status: "unavailable", reason: "forbidden" };
    if (state.status === "ready") return { status: "ready", sessions: state.snapshot.sessions };
    return state;
  }, [allowed, enabled, hasServerInfo, state, supported]);
  const retainedServerIdRef = useRef(serverId);
  const serverChanged = retainedServerIdRef.current !== serverId;
  retainedServerIdRef.current = serverId;
  // Retain the last settled snapshot across temporary disconnects while `enabled`,
  // and clear retention whenever the caller turns observation off or switches hosts.
  return useRetainedValue(
    live,
    serverChanged || !enabled || (isOnline && live.status !== "loading"),
  );
}
