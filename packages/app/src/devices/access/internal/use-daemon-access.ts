import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  type AccessAccountsSnapshot,
  type AccessPolicySetResponse,
  type AccessStatusGetResponse,
} from "@getpaseo/client";
import type { AccessMode } from "@getpaseo/protocol/access";
import { useFetchQuery } from "@/data/query";
import { useAccountDirectory, type Directory } from "@/accounts";
import { messageOf } from "@/utils/message-of";
import { getAppDeviceKeyStore } from "@/devices/device-key-store";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { DeviceKeyState } from "./model";

type AccessStatusResult = AccessStatusGetResponse["payload"];
type AccessPolicySetResult = AccessPolicySetResponse["payload"];

export interface DaemonAccessData {
  policy: AccessStatusResult["policy"];
  currentAccount: AccessStatusResult["currentAccount"];
  accounts: AccessAccountsSnapshot["accounts"];
  /** Omitted by the host for a caller that cannot manage access. */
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
  deviceKey: DeviceKeyState;
  setPolicy(input: {
    mode?: AccessMode;
    relayRequiresAuth?: boolean;
  }): Promise<AccessPolicySetResult>;
  revokeCredential(credentialId: string): Promise<void>;
  revokeAccount(accountId: string): Promise<void>;
  revokeInvitation(invitationId: string): Promise<void>;
}

export interface AccessSources {
  epoch: number;
  statusData: AccessStatusResult | undefined;
  statusError: unknown;
  directory: Directory | null;
}

/**
 * Joins the host's two answers. Each keeps its own error, so one arriving never hides the other
 * failing, and a directory from an earlier connection is no answer for the current one.
 */
export function resolveAccessState(sources: AccessSources): DaemonAccessState {
  const { epoch, statusData, statusError } = sources;
  const directory = sources.directory?.epoch === epoch ? sources.directory : null;
  const error = statusData === undefined && statusError ? messageOf(statusError) : directory?.error;
  if (error) return { status: "error", message: error };
  if (!statusData || !directory?.snapshot) return { status: "loading" };
  return {
    status: "ready",
    policy: statusData.policy,
    currentAccount: statusData.currentAccount,
    accounts: directory.snapshot.accounts,
    invitations: directory.snapshot.invitations,
    directoryReceivedAtMs: directory.receivedAtMs,
  };
}

/** Keyed by connection too: a reconnect can sign in as another account. */
function accessStatusQueryKey(serverId: string, connectionEpoch: number) {
  return ["access-status", serverId, connectionEpoch] as const;
}

/**
 * The host's access status (policy and who is signed in) for this connection, fetched again when
 * the host reconnects or its server info changes. One query per host connection: every reader of
 * the policy shares it, and `setPolicy` writes it.
 */
export function useAccessStatus(serverId: string, enabled: boolean) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const isConnected = runtimeSnapshot?.connectionStatus === "online";
  const epoch = runtimeSnapshot?.connectionEpoch ?? 0;
  const statusQuery = useFetchQuery({
    queryKey: accessStatusQueryKey(serverId, epoch),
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
  return statusQuery;
}

/**
 * The host's access policy, accounts and invitations, kept current while mounted. The policy and who
 * is signed in are fetched again whenever the host reconnects or its server info changes; accounts
 * arrive as pushes.
 */
export function useDaemonAccess(serverId: string, enabled: boolean): DaemonAccess {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const epoch = runtimeSnapshot?.connectionEpoch ?? 0;
  const directory = useAccountDirectory(serverId, enabled);
  const [keyRead, setKeyRead] = useState<{ serverId: string; publicKeyB64: string | null } | null>(
    null,
  );

  useEffect(() => {
    let active = true;
    // A device with no readable key cannot be told apart by key. The live session still names it
    // when the host lists clients, so no key is a state, not a failure.
    void (async () => {
      const publicKeyB64 = await getAppDeviceKeyStore()
        .peekPublicKeyB64(serverId)
        .catch(() => null);
      if (active) setKeyRead({ serverId, publicKeyB64 });
    })();
    return () => {
      active = false;
    };
    // A host saves a new key when it admits this device, so read again after each connection.
  }, [serverId, epoch]);
  const deviceKey = useMemo<DeviceKeyState>(
    () =>
      keyRead?.serverId === serverId
        ? { status: "ready", publicKeyB64: keyRead.publicKeyB64 }
        : { status: "loading" },
    [keyRead, serverId],
  );

  const statusQuery = useAccessStatus(serverId, enabled);

  const requireClient = useCallback(() => {
    if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
    return client;
  }, [client, t]);

  const setPolicy = useCallback<DaemonAccess["setPolicy"]>(
    async (input) => {
      const result = await requireClient().setAccessPolicy(input);
      queryClient.setQueryData<AccessStatusResult>(
        accessStatusQueryKey(serverId, epoch),
        (previous) => (previous ? { ...previous, policy: result.policy } : previous),
      );
      return result;
    },
    [epoch, queryClient, requireClient, serverId],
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

  const state = useMemo(
    () =>
      resolveAccessState({
        epoch,
        statusData: statusQuery.data,
        statusError: statusQuery.error,
        directory,
      }),
    [directory, epoch, statusQuery.data, statusQuery.error],
  );

  return { state, deviceKey, setPolicy, revokeCredential, revokeAccount, revokeInvitation };
}
