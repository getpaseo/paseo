import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  openInviteForm,
  type InviteFormModel,
  type InviteFormState,
  type InviteTargetAccount,
} from "./invite-form-model";
import { useDaemonAccess } from "./use-daemon-access";
import { useInviteEndpoints } from "./use-invite-endpoints";

export interface InviteForm {
  model: InviteFormModel;
  state: InviteFormState;
  /** The host refused to say who is signed in. */
  loadError: string | null;
  enableRelay: ReturnType<typeof useInviteEndpoints>["enableRelay"];
}

/**
 * Lifetime of one `+ Pair or invite` form: the model is built once per mount and the host's
 * answers flow into it as they arrive, so the in-progress form survives any background refresh.
 */
export function useInviteForm(
  serverId: string,
  targetAccount: InviteTargetAccount | null,
): InviteForm {
  const access = useDaemonAccess(serverId, true);
  const { endpoints, enableRelay } = useInviteEndpoints(serverId);
  const { createInvitation } = access;

  const latestCreate = useRef(createInvitation);
  useEffect(() => {
    latestCreate.current = createInvitation;
  }, [createInvitation]);

  const [model] = useState(() =>
    openInviteForm(
      { currentAccountId: null, targetAccount, endpoints: null },
      { createInvitation: (request) => latestCreate.current(request) },
    ),
  );
  useEffect(
    () => () => {
      model.close();
    },
    [model],
  );

  const currentAccountId = access.state.status === "ready" ? access.state.currentAccount.id : null;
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
  return {
    model,
    state,
    loadError: access.state.status === "error" ? access.state.message : null,
    enableRelay,
  };
}
