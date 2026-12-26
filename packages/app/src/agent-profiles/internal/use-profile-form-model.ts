import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { toErrorMessage } from "@/utils/error-messages";
import {
  useAgentProfileActions,
  useReportAgentProfileWriteError,
} from "./use-agent-profile-actions";
import {
  openAgentProfileForm,
  type AgentProfileFormModel,
  type AgentProfileFormSnapshot,
  type AgentProfileFormState,
  type AgentProfileSeed,
  type AgentProfileValue,
  type AgentProfileWriteKind,
} from "./profile-form-model";
import { useAgentProfileFormCatalog, useAgentProfileFormControls } from "./use-profile-form-inputs";

/**
 * One model per mount. The sheet or drawer host keys its session on mode + profile id,
 * so create and edit never share an instance and reopening always starts from the record.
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
  /**
   * The editor's writes. One runs at a time, and why one failed stays on the form. `save` and
   * `remove` resolve to whether the host was written.
   */
  save: () => Promise<boolean>;
  /** Copies the profile the editor opened on. Resolves with the copy's id, or `null`. */
  duplicate: () => Promise<string | null>;
  /** Removes it without asking. */
  remove: () => Promise<boolean>;
}

/**
 * Shared form session used by both the desktop inspector drawer and the modal sheet.
 * Lifting this above drawer/modal framing lets responsive switches preserve unsaved edits.
 */
export function useAgentProfileFormSession({
  serverId,
  mode,
  profile,
  seed,
  onSave,
  onSaved,
}: {
  serverId: string;
  mode: "create" | "edit";
  profile?: AgentProfile;
  seed?: AgentProfileSeed;
  onSave: (value: AgentProfileValue) => Promise<void>;
  onSaved: () => void;
}): AgentProfileFormSession {
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const snapshot = useMemo<AgentProfileFormSnapshot>(
    () => ({
      mode,
      ...(profile ? { profile } : {}),
      ...(seed ? { seed } : {}),
      ...(entries ? { entries } : {}),
    }),
    [entries, mode, profile, seed],
  );
  const model = useAgentProfileFormModel(snapshot);
  const state = useAgentProfileFormState(model);
  useAgentProfileFormCatalog({ serverId, model });
  useAgentProfileFormControls({ serverId, model, state });
  const mountedRef = useRef(true);
  const reportError = useReportAgentProfileWriteError();
  const actions = useAgentProfileActions(serverId);
  const profileId = profile?.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runWrite = useCallback(
    async <T>(kind: AgentProfileWriteKind, write: () => Promise<T>): Promise<T | null> => {
      if (!model.startWrite(kind)) {
        return null;
      }
      try {
        const written = await write();
        model.finishWrite(null);
        return written;
      } catch (error) {
        model.finishWrite(toErrorMessage(error));
        // An editor that was left cannot show the failure.
        if (!mountedRef.current) {
          reportError(error);
        }
        return null;
      }
    },
    [model, reportError],
  );

  const save = useCallback(async (): Promise<boolean> => {
    const value = model.getState().submitValue;
    if (!value) {
      return false;
    }
    const saved = await runWrite("save", async () => {
      await onSave(value);
      // Only notify completion while this session is still active; switching profiles
      // mid-save unmounts this session and must not close the next editor's draft.
      if (mountedRef.current) {
        onSaved();
      }
      return true;
    });
    return saved ?? false;
  }, [model, onSave, onSaved, runWrite]);

  const duplicate = useCallback(async (): Promise<string | null> => {
    if (profileId === undefined) {
      return null;
    }
    return runWrite("duplicate", () => actions.duplicate(profileId));
  }, [actions, profileId, runWrite]);

  const remove = useCallback(async (): Promise<boolean> => {
    if (profileId === undefined) {
      return false;
    }
    const removed = await runWrite("remove", async () => {
      await actions.remove(profileId);
      return true;
    });
    return removed ?? false;
  }, [actions, profileId, runWrite]);

  return useMemo(
    () => ({ model, state, isDirty: state.isDirty, save, duplicate, remove }),
    [duplicate, model, remove, save, state],
  );
}
