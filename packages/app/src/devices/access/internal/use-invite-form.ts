import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useAccountDirectory } from "@/accounts";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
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
  const { endpoints, currentAccountId, enableRelay } = useInviteEndpoints(serverId);
  // This form only opens on a host with accounts. A reconnect reads the directory afresh.
  const directory = useAccountDirectory(serverId, true)?.snapshot ?? null;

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
  useEffect(() => {
    if (directory) model.applyDirectory(directory);
  }, [model, directory]);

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
