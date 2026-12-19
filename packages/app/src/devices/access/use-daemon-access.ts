import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AccessInvitationRequest, AccessMode } from "@getpaseo/protocol/access";
import { getAppDeviceKeyStore } from "@/devices/device-key-store";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

type AccessStatusResult = Awaited<ReturnType<DaemonClient["getAccessStatus"]>>;
type AccessPolicySetResult = Awaited<ReturnType<DaemonClient["setAccessPolicy"]>>;
type AccessInvitationCreateResult = Awaited<ReturnType<DaemonClient["createAccessInvitation"]>>;

export interface DaemonAccessData {
  policy: AccessStatusResult["policy"];
  currentAccount: AccessStatusResult["currentAccount"];
  accounts: AccessAccountsSnapshot["accounts"];
  /** Omitted by the daemon for a caller that cannot manage access. */
  invitations: AccessAccountsSnapshot["invitations"];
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

interface Loaded {
  status: AccessStatusResult | null;
  directory: AccessAccountsSnapshot | null;
  error: string | null;
}

const NOTHING_LOADED: Loaded = { status: null, directory: null, error: null };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readDevicePublicKey(): Promise<string | null> {
  // An unavailable key store means this device cannot be told apart by key. The live session still
  // names it when the daemon lists clients, so absence is a state, not a failure.
  return getAppDeviceKeyStore()
    .getOrCreateKeypair()
    .then((keypair) => keypair.publicKeyB64)
    .catch(() => null);
}

/**
 * The daemon's access policy, accounts and invitations for one host, kept current while mounted.
 * Accounts arrive as pushes. The policy is read once and follows this device's own changes, because
 * the daemon does not push policy edits made elsewhere.
 */
export function useDaemonAccess(serverId: string, enabled: boolean): DaemonAccess {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const [loaded, setLoaded] = useState<Loaded>(NOTHING_LOADED);
  const [currentDevicePublicKeyB64, setPublicKey] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      const key = await readDevicePublicKey();
      if (active) setPublicKey(key);
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled || !client) {
      setLoaded(NOTHING_LOADED);
      return;
    }
    let active = true;
    const fail = (error: unknown) => {
      if (active) setLoaded((previous) => ({ ...previous, error: messageOf(error) }));
    };
    void (async () => {
      try {
        const status = await client.getAccessStatus();
        if (active) setLoaded((previous) => ({ ...previous, status, error: null }));
      } catch (error) {
        fail(error);
      }
    })();

    const observation = client.observeAccessAccounts();
    const apply = (snapshot: AccessAccountsSnapshot) => {
      if (active) setLoaded((previous) => ({ ...previous, directory: snapshot, error: null }));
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
      const result = await requireClient().setAccessPolicy(input);
      setLoaded((previous) => ({
        ...previous,
        status: previous.status ? { ...previous.status, policy: result.policy } : previous.status,
      }));
      return result;
    },
    [requireClient],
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

  const state = useMemo<DaemonAccessState>(() => {
    if (loaded.error !== null) return { status: "error", message: loaded.error };
    if (!loaded.status || !loaded.directory) return { status: "loading" };
    return {
      status: "ready",
      policy: loaded.status.policy,
      currentAccount: loaded.status.currentAccount,
      accounts: loaded.directory.accounts,
      invitations: loaded.directory.invitations,
    };
  }, [loaded]);

  return {
    state,
    currentDevicePublicKeyB64,
    setPolicy,
    revokeCredential,
    revokeAccount,
    revokeInvitation,
    createInvitation,
  };
}
