import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  openInviteForm,
  type InviteFormModel,
  type InviteFormState,
  type InviteTargetAccount,
} from "./invite-form-model";
import type { RelayEnabling } from "@/devices/use-relay-pairing";
import { useInviteEndpoints } from "./use-invite-endpoints";

export interface InviteForm {
  model: InviteFormModel;
  state: InviteFormState;
  enableRelay: RelayEnabling;
}

/**
 * Lifetime of one `+ Pair or invite` form: the model is built once per mount and the host's
 * answers flow into it as they arrive, so a form in progress survives any background refresh.
 */
export function useInviteForm(
  serverId: string,
  targetAccount: InviteTargetAccount | null,
): InviteForm {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const { endpoints, enableRelay } = useInviteEndpoints(serverId);

  // The account this connection signed in as; a reconnect can sign in as another one.
  const currentAccountId = isConnected ? (serverInfo?.currentAccount?.id ?? null) : null;

  const latestClient = useRef(client);
  const latestDisconnectedMessage = useRef(t("workspace.terminal.hostDisconnected"));
  useEffect(() => {
    latestClient.current = client;
    latestDisconnectedMessage.current = t("workspace.terminal.hostDisconnected");
  }, [client, t]);

  const [model] = useState(() =>
    openInviteForm(
      { currentAccountId: null, targetAccount, endpoints: null },
      {
        async createInvitation(request) {
          if (!latestClient.current) throw new Error(latestDisconnectedMessage.current);
          return latestClient.current.createAccessInvitation(request);
        },
      },
    ),
  );
  useEffect(() => {
    model.applyCurrentAccount(currentAccountId);
  }, [model, currentAccountId]);
  useEffect(() => {
    model.applyEndpoints(endpoints);
  }, [model, endpoints]);

  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  // The share step counts down to the invite's expiry; the model only speaks up when it changes.
  const sharing = state.step === "share";
  useEffect(() => {
    if (!sharing) return;
    const timer = setInterval(model.refresh, 1_000);
    return () => clearInterval(timer);
  }, [model, sharing]);

  return { model, state, enableRelay };
}
