import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AccessInvitationRequest, AccessMode } from "@getpaseo/protocol/access";
import { useFetchQuery } from "@/data/query";
import { getAppDeviceKeyStore, type AppDeviceKeyStore } from "@/devices/device-key-store";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

type AccessStatusResult = Awaited<ReturnType<DaemonClient["getAccessStatus"]>>;
type AccessPolicySetResult = Awaited<ReturnType<DaemonClient["setAccessPolicy"]>>;
type AccessInvitationCreateResult = Awaited<ReturnType<DaemonClient["createAccessInvitation"]>>;

export interface DaemonAccessData {
  policy: AccessStatusResult["policy"];
  currentAccount: AccessStatusResult["currentAccount"];
  accounts: AccessAccountsSnapshot["accounts"];
  /** Omitted by the daemon for a caller that cannot manage access. */
  invitations: AccessAccountsSnapshot["invitations"];
  /** When the directory last arrived, so a relative time is never older than what it describes. */
  directoryReceivedAtMs: number;
}

export type DaemonAccessState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | ({ status: "ready" } & DaemonAccessData);

export interface DaemonAccess {
  state: DaemonAccessState;
  /** This device's own public key, which names its credential without asking the daemon. */
  currentDevicePublicKeyB64: string | null;
  setPolicy(input: {
    mode?: AccessMode;
    relayRequiresAuth?: boolean;
  }): Promise<AccessPolicySetResult>;
  revokeCredential(credentialId: string): Promise<void>;
  revokeAccount(accountId: string): Promise<void>;
  revokeInvitation(invitationId: string): Promise<void>;
  /** The token comes back once; the daemon keeps only its hash. */
  createInvitation(request: AccessInvitationRequest): Promise<AccessInvitationCreateResult>;
}

type AccountsObservation = Pick<
  ReturnType<DaemonClient["observeAccessAccounts"]>,
  "subscribe" | "release"
> & { ready: Promise<unknown> };

/** What the access screen asks of a daemon client. */
export type DaemonAccessClient = Pick<
  DaemonClient,
  | "getAccessStatus"
  | "setAccessPolicy"
  | "revokeAccessCredential"
  | "revokeAccessAccount"
  | "revokeAccessInvitation"
  | "createAccessInvitation"
> & { observeAccessAccounts(): AccountsObservation };

/** The host runtime and device key store `useDaemonAccessWith` reads, so a test can supply fakes. */
export interface DaemonAccessPorts {
  serverId: string;
  client: DaemonAccessClient | null;
  isConnected: boolean;
  /** Bumps on every new connection to the host, which can sign in as another account. */
  connectionEpoch: number;
  /** Replaced when the host's permissions or signed-in account change. */
  serverInfo: unknown;
  deviceKeyStore: Pick<AppDeviceKeyStore, "peekPublicKeyB64">;
}

interface Directory {
  snapshot: AccessAccountsSnapshot | null;
  receivedAtMs: number;
  error: string | null;
}

const NO_DIRECTORY: Directory = { snapshot: null, receivedAtMs: 0, error: null };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keyed by connection too: a reconnect can sign in as another account. */
export function accessStatusQueryKey(serverId: string, connectionEpoch: number) {
  return ["access-status", serverId, connectionEpoch] as const;
}

/**
 * The daemon's access policy, accounts and invitations for one host, kept current while mounted.
 * The policy and who is signed in are fetched, and refetched when the host reconnects or its server
 * info changes. Accounts arrive as pushes. Each source keeps its own error, so one source's
 * success never hides the other's failure.
 */
export function useDaemonAccess(serverId: string, enabled: boolean): DaemonAccess {
  const client = useHostRuntimeClient(serverId);
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  return useDaemonAccessWith(
    {
      serverId,
      client,
      isConnected: runtimeSnapshot?.connectionStatus === "online",
      connectionEpoch: runtimeSnapshot?.connectionEpoch ?? 0,
      serverInfo,
      deviceKeyStore: getAppDeviceKeyStore(),
    },
    enabled,
  );
}

export function useDaemonAccessWith(ports: DaemonAccessPorts, enabled: boolean): DaemonAccess {
  const { serverId, client, isConnected, connectionEpoch, serverInfo, deviceKeyStore } = ports;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [directory, setDirectory] = useState<Directory>(NO_DIRECTORY);
  const [devicePublicKey, setDevicePublicKey] = useState<{
    resolved: boolean;
    value: string | null;
  }>({ resolved: false, value: null });

  // The latest client, so a policy change that finishes after a reconnect cannot write the old
  // host's answer into the new session.
  const latestClient = useRef(client);
  useEffect(() => {
    latestClient.current = client;
    return () => {
      latestClient.current = null;
    };
  }, [client]);

  useEffect(() => {
    let active = true;
    // An unavailable key store means this device cannot be told apart by key. The live session still
    // names it when the daemon lists clients, so absence is a state, not a failure.
    void (async () => {
      const value = await deviceKeyStore.peekPublicKeyB64().catch(() => null);
      if (active) setDevicePublicKey({ resolved: true, value });
    })();
    return () => {
      active = false;
    };
  }, [deviceKeyStore]);

  const statusQuery = useFetchQuery({
    queryKey: accessStatusQueryKey(serverId, connectionEpoch),
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.getAccessStatus();
    },
    enabled: enabled && Boolean(client) && isConnected,
    dataShape: "value",
    staleTimeMs: 0,
    retry: 1,
  });
  const { refetch: refetchStatus } = statusQuery;
  const previousServerInfo = useRef(serverInfo);
  useEffect(() => {
    // A host whose permissions or account changed answers differently.
    if (previousServerInfo.current === serverInfo) return;
    previousServerInfo.current = serverInfo;
    if (enabled && client && isConnected) void refetchStatus();
  }, [client, enabled, isConnected, refetchStatus, serverInfo]);

  useEffect(() => {
    if (!enabled || !client) {
      setDirectory(NO_DIRECTORY);
      return;
    }
    let active = true;
    const fail = (error: unknown) => {
      if (active) setDirectory((previous) => ({ ...previous, error: messageOf(error) }));
    };
    const observation = client.observeAccessAccounts();
    const apply = (snapshot: AccessAccountsSnapshot) => {
      if (active) setDirectory({ snapshot, receivedAtMs: Date.now(), error: null });
    };
    const unsubscribe = observation.subscribe({
      snapshot: (snapshot) => apply(snapshot),
      update: (message) => {
        if (message.type === "access.accounts.changed") {
          apply(message.payload);
        }
      },
      error: fail,
    });
    observation.ready.catch(fail);

    return () => {
      active = false;
      unsubscribe();
      void observation.release();
    };
  }, [client, enabled]);

  const requireClient = useCallback(() => {
    if (!client) {
      throw new Error(t("workspace.terminal.hostDisconnected"));
    }
    return client;
  }, [client, t]);

  const setPolicy = useCallback<DaemonAccess["setPolicy"]>(
    async (input) => {
      const requested = requireClient();
      const result = await requested.setAccessPolicy(input);
      if (latestClient.current === requested) {
        queryClient.setQueryData<AccessStatusResult>(
          accessStatusQueryKey(serverId, connectionEpoch),
          (previous) => (previous ? { ...previous, policy: result.policy } : previous),
        );
      }
      return result;
    },
    [connectionEpoch, queryClient, requireClient, serverId],
  );
  const revokeCredential = useCallback<DaemonAccess["revokeCredential"]>(
    async (credentialId) => {
      await requireClient().revokeAccessCredential(credentialId);
    },
    [requireClient],
  );
  const revokeAccount = useCallback<DaemonAccess["revokeAccount"]>(
    async (accountId) => {
      await requireClient().revokeAccessAccount(accountId);
    },
    [requireClient],
  );
  const revokeInvitation = useCallback<DaemonAccess["revokeInvitation"]>(
    async (invitationId) => {
      await requireClient().revokeAccessInvitation(invitationId);
    },
    [requireClient],
  );

  const createInvitation = useCallback<DaemonAccess["createInvitation"]>(
    (request) => requireClient().createAccessInvitation(request),
    [requireClient],
  );

  const status = statusQuery.data;
  const statusError =
    status === undefined && statusQuery.error ? messageOf(statusQuery.error) : null;
  const state = useMemo<DaemonAccessState>(() => {
    const error = statusError ?? directory.error;
    if (error !== null) return { status: "error", message: error };
    if (!status || !directory.snapshot || !devicePublicKey.resolved) return { status: "loading" };
    return {
      status: "ready",
      policy: status.policy,
      currentAccount: status.currentAccount,
      accounts: directory.snapshot.accounts,
      invitations: directory.snapshot.invitations,
      directoryReceivedAtMs: directory.receivedAtMs,
    };
  }, [devicePublicKey.resolved, directory, status, statusError]);

  return {
    state,
    currentDevicePublicKeyB64: devicePublicKey.value,
    setPolicy,
    revokeCredential,
    revokeAccount,
    revokeInvitation,
    createInvitation,
  };
}
