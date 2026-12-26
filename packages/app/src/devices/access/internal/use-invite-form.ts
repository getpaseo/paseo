import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useFollowAccountDirectory } from "@/accounts";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  openInviteForm,
  type InviteFlow,
  type InviteFormModel,
  type InviteFormState,
} from "./invite-form-model";
import type { RelayEnabling } from "@/devices/use-relay-pairing";
import { useInviteEndpoints } from "./use-invite-endpoints";

export interface InviteForm {
  model: InviteFormModel;
  state: InviteFormState;
  enableRelay: RelayEnabling;
}

/**
 * Lifetime of one invite sheet ("Connect another device" or "Invite someone"): the model is built
 * once per mount and the host's answers flow into it as they arrive, so a flow in progress survives
 * any background refresh or temporary disconnect.
 */
export function useInviteForm(serverId: string, flow: InviteFlow): InviteForm {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const { endpoints, currentAccountId, accountCurrent, accountError, retryAccount, enableRelay } =
    useInviteEndpoints(serverId);

  const latestClient = useRef(client);
  const latestRetryAccount = useRef(retryAccount);
  const latestDisconnectedMessage = useRef(t("workspace.terminal.hostDisconnected"));
  useEffect(() => {
    latestClient.current = client;
    latestRetryAccount.current = retryAccount;
    latestDisconnectedMessage.current = t("workspace.terminal.hostDisconnected");
  }, [client, retryAccount, t]);

  const [model] = useState(() =>
    openInviteForm(
      { flow, currentAccountId: null, endpoints: null },
      {
        async createInvitation(request) {
          if (!latestClient.current) throw new Error(latestDisconnectedMessage.current);
          return latestClient.current.createAccessInvitation(request);
        },
        retryAccount() {
          latestRetryAccount.current();
        },
      },
    ),
  );
  // Only pass an account ID confirmed on the current connection epoch; null while stale or unknown.
  const confirmedAccountId = accountCurrent ? currentAccountId : null;
  useEffect(() => {
    model.applyCurrentAccount(confirmedAccountId, accountError);
  }, [model, confirmedAccountId, accountError]);
  useEffect(() => {
    model.applyEndpoints(endpoints);
  }, [model, endpoints]);
  // This sheet only opens on a host with accounts. A reconnect reads the directory afresh.
  useFollowAccountDirectory(serverId, model.applyDirectory);

  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  // A live invite counts down to its expiry; the model only speaks up when it changes.
  const countingDown = state.step === "share" && state.status === "live";
  useEffect(() => {
    if (!countingDown) return;
    const timer = setInterval(model.refresh, 1_000);
    return () => clearInterval(timer);
  }, [model, countingDown]);

  return { model, state, enableRelay };
}
