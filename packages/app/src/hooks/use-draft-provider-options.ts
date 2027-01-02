import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AgentProvider, ProviderOptions } from "@getpaseo/protocol/agent-types";
import {
  type DraftOptionsModel,
  draftControlsRequest,
  openDraftOptions,
  ownDraftOptions,
  shownDraftOptions,
  viewDraftOptions,
} from "@/agent-controls/draft-options-model";
import type { ComposerOptionControls } from "@/agent-controls/option-controls";
import { useHostQuery } from "@/data/host-query";
import { mergeProviderPreferences, useFormPreferences } from "./use-form-preferences";

/**
 * Adapter between a draft's options model and the screen: it sends the model's complete options
 * to the daemon, hands the answer back, and persists the user's toggles as last-used values.
 */
export function useDraftProviderOptions(input: {
  serverId: string | null | undefined;
  provider: AgentProvider | null;
  /** The form's provider as it is now, which a render may not have reached yet. */
  getProvider: () => AgentProvider | null;
  cwd: string | null | undefined;
  modeId: string | null | undefined;
  modelId: string | null | undefined;
  thinkingOptionId: string | null | undefined;
  initialOptions?: ProviderOptions;
  /** Called before an explicit option edit is applied (e.g. to supersede a queued profile). */
  onUserOptionEdit?: () => void;
  /** A staged switch owns its model, including its initial selection and remembered values. */
  model?: DraftOptionsModel;
}) {
  const {
    serverId,
    provider,
    getProvider,
    cwd,
    modeId,
    modelId,
    thinkingOptionId,
    initialOptions,
    onUserOptionEdit,
  } = input;
  const [formModel] = useState(() =>
    openDraftOptions({ provider, seed: initialOptions, currentProvider: getProvider }),
  );
  const model = input.model ?? formModel;
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  const { preferences, updatePreferences } = useFormPreferences();
  const normalizedCwd = cwd?.trim() || "";
  const persisted = preferences.providerPreferences?.[provider ?? ""]?.options;

  useEffect(() => {
    if (model === formModel) model.observeProvider(getProvider());
  }, [formModel, getProvider, model, provider]);
  useEffect(() => {
    if (model === formModel) model.setRemembered(persisted ?? {});
  }, [formModel, model, persisted]);

  const ownOptions = ownDraftOptions(state);
  const draftConfig = useMemo(
    () =>
      draftControlsRequest(state, {
        provider,
        cwd: normalizedCwd,
        modeId,
        modelId,
        thinkingOptionId,
      }),
    [modeId, modelId, normalizedCwd, provider, state, thinkingOptionId],
  );
  const queryKey = useMemo(
    () => ["providerControls", serverId ?? null, draftConfig],
    [draftConfig, serverId],
  );
  const requestKey = JSON.stringify(queryKey);
  // COMPAT(claudeUltracodePreference): added in v0.17.0, remove after 2027-05-18.
  const retainLegacyUltracode = useCallback(
    () =>
      thinkingOptionId === "ultracode"
        ? model.retainResolvedOption("ultracode", requestKey)
        : undefined,
    [model, requestKey, thinkingOptionId],
  );

  const { data } = useHostQuery({
    serverId,
    queryKey,
    dataShape: "value",
    staleTimeMs: 5 * 60 * 1000,
    enabled: Boolean(serverId && draftConfig),
    read: async (hostClient) => {
      if (!draftConfig) {
        throw new Error("Missing provider controls request");
      }
      const payload = await hostClient.listProviderControls(draftConfig);
      if (payload.error) {
        throw new Error(payload.error);
      }
      return { controls: payload.controls ?? [], options: payload.options ?? {} };
    },
  });

  useEffect(() => {
    if (provider && data) model.applyResolved({ provider, requestKey, ...data });
  }, [data, model, provider, requestKey]);

  // An edit belongs to the provider the form has now, even before the render that shows it.
  const setOption = useCallback(
    (key: string, value: unknown) => {
      onUserOptionEdit?.();
      model.setOption(key, value);
      const current = getProvider();
      if (!current) return;
      void updatePreferences((stored) =>
        mergeProviderPreferences({
          preferences: stored,
          provider: current,
          updates: { options: { [key]: value } },
        }),
      ).catch((error) => {
        console.warn("[useDraftProviderOptions] persist option preference failed", error);
      });
    },
    [getProvider, model, onUserOptionEdit, updatePreferences],
  );

  const view = viewDraftOptions(state, { provider, requestKey });
  const viewControls = view?.controls;
  const viewOptions = view?.options;
  const optionControls = useMemo<ComposerOptionControls | undefined>(
    () =>
      viewControls && viewOptions
        ? { controls: viewControls, options: viewOptions, onSetOption: setOption }
        : undefined,
    [setOption, viewControls, viewOptions],
  );

  // What the draft will create with, the plugin's own edits included, before the daemon answers.
  const shownOptions = shownDraftOptions(state, { provider, requestKey });

  return {
    optionControls,
    options: ownOptions,
    shownOptions,
    setOption,
    retainLegacyUltracode,
    applyProfile: model.applyProfile,
  };
}
