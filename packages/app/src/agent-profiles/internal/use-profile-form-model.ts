import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { toErrorMessage } from "@/utils/error-messages";
import {
  openAgentProfileForm,
  type AgentProfileFormModel,
  type AgentProfileFormSnapshot,
  type AgentProfileFormState,
  type AgentProfileValue,
} from "./profile-form-model";
import { useAgentProfileFormCatalog, useAgentProfileFormControls } from "./use-profile-form-inputs";

/**
 * One model per mount. The profile page and the edit sheet are keyed by profile, so two profiles
 * never share an instance and reopening always starts from the record.
 */
export function useAgentProfileFormModel(
  snapshot: AgentProfileFormSnapshot,
): AgentProfileFormModel {
  const [model] = useState(() => openAgentProfileForm(snapshot));

  useEffect(() => {
    return () => {
      model.close();
    };
  }, [model]);

  return model;
}

export function useAgentProfileFormState(model: AgentProfileFormModel): AgentProfileFormState {
  return useSyncExternalStore(model.subscribe, model.getState, model.getState);
}

export interface AgentProfileFormSession {
  model: AgentProfileFormModel;
  state: AgentProfileFormState;
  isDirty: boolean;
  save: () => Promise<boolean>;
}

/** The form session behind the profile page and the edit sheet. */
export function useAgentProfileFormSession({
  serverId,
  mode,
  profile,
  onSave,
  onSaved,
}: {
  serverId: string;
  mode: "create" | "edit";
  profile?: AgentProfile;
  onSave: (value: AgentProfileValue) => Promise<void>;
  onSaved: () => void;
}): AgentProfileFormSession {
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const snapshot = useMemo<AgentProfileFormSnapshot>(
    () => ({
      mode,
      ...(profile ? { profile } : {}),
      ...(entries ? { entries } : {}),
    }),
    [entries, mode, profile],
  );
  const model = useAgentProfileFormModel(snapshot);
  const state = useAgentProfileFormState(model);
  useAgentProfileFormCatalog({ serverId, model });
  useAgentProfileFormControls({ serverId, model, state });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const save = useCallback(async (): Promise<boolean> => {
    const value = model.getState().submitValue;
    if (!value) {
      return false;
    }
    model.setSubmitError(null);
    model.setSubmitting(true);
    try {
      await onSave(value);
      // Only notify completion while this session is still active; leaving mid-save unmounts it,
      // and a finished save must not move the user from wherever they went.
      if (mountedRef.current) {
        onSaved();
      }
      return true;
    } catch (error) {
      model.setSubmitError(toErrorMessage(error));
      return false;
    } finally {
      model.setSubmitting(false);
    }
  }, [model, onSave, onSaved]);

  return useMemo(() => ({ model, state, isDirty: state.isDirty, save }), [model, save, state]);
}
