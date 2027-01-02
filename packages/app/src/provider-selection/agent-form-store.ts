import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import type { AgentModelDefinition, AgentProvider } from "@getpaseo/protocol/agent-types";
import type { MaterializedAgentProfile } from "@/agent-profiles";
import type { FormPreferences } from "@/hooks/use-form-preferences";
import {
  INITIAL_AGENT_FORM_RESOLUTION,
  INITIAL_USER_MODIFIED,
  resolveAgentForm,
  type AgentFormAction,
  type AgentFormInputs,
  type AgentFormReducerState,
  type FormState,
} from "@/provider-selection/resolve-agent-form";

/** What the host offers right now. The store reads it when a command runs, never earlier. */
export interface AgentFormCatalog {
  /** Whether the host has delivered a providers snapshot yet. Defaults to true when omitted. */
  hasSnapshot?: boolean;
  /** The providers the host can run right now. */
  selectableProviders: ReadonlyMap<AgentProvider, AgentProviderDefinition>;
  /** Providers the host is offering or still loading. */
  resolvableProviders?: ReadonlyMap<AgentProvider, AgentProviderDefinition>;
  /** Each provider's selectable models; empty when the host has listed none. */
  models: ReadonlyMap<string, AgentModelDefinition[]>;
  providerPreferences: (
    provider: AgentProvider,
  ) => NonNullable<FormPreferences["providerPreferences"]>[AgentProvider] | undefined;
}

export interface AppliedAgentProfile {
  profile: MaterializedAgentProfile;
  previousProvider: AgentProvider | null;
  form: FormState;
}

/**
 * The draft form as a plain model: `resolveAgentForm` applied synchronously. A command reads
 * `getState()` and the catalog when it runs, so the one after `await setProvider(...)` sees the
 * new provider instead of the render that created it.
 */
export interface AgentFormStore {
  getState: () => AgentFormReducerState;
  dispatch: (action: AgentFormAction) => void;
  subscribe: (listener: () => void) => () => void;
  /** `false` when the provider is unknown or not ready; the form is left as it was. */
  setProviderAndModel: (provider: AgentProvider, modelId: string) => boolean;
  /** The id is kept as given; a catalog that does not list it is the provider's to refuse. */
  setModel: (modelId: string) => void;
  /**
   * Applies the profile when its provider is selectable, queues it while the provider is still
   * loading, or clears any pending profile when the provider is unavailable.
   */
  applyProfile: (profile: MaterializedAgentProfile) => AppliedAgentProfile | null;
  clearPendingProfile: () => void;
  /** Applies new inputs and resolves any pending profile whose provider settled. */
  syncInputs: (action: AgentFormInputs) => AppliedAgentProfile | null;
}

function buildApplyProfileAction(
  profile: MaterializedAgentProfile,
  providerDef: AgentProviderDefinition,
  host: AgentFormCatalog,
): Extract<AgentFormAction, { type: "APPLY_PROFILE_FROM_USER" }> {
  const provider = profile.provider as AgentProvider;
  return {
    type: "APPLY_PROFILE_FROM_USER",
    provider,
    modelId: profile.modelId,
    modeId: profile.modeId,
    thinkingOptionId: profile.thinkingOptionId,
    systemPrompt: profile.systemPrompt,
    providerDef,
    providerModels: host.models.get(provider) ?? null,
    providerPrefs: host.providerPreferences(provider),
  };
}

export function openAgentForm(catalog: () => AgentFormCatalog): AgentFormStore {
  let state: AgentFormReducerState = {
    form: { provider: null, modeId: "", model: "", thinkingOptionId: "", systemPrompt: "" },
    userModified: INITIAL_USER_MODIFIED,
    resolution: INITIAL_AGENT_FORM_RESOLUTION,
    pendingProfile: null,
  };
  const listeners = new Set<() => void>();
  function commit(next: AgentFormReducerState): void {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  }
  function dispatch(action: AgentFormAction): void {
    commit(resolveAgentForm(state, action));
  }
  return {
    getState: () => state,
    dispatch,
    setProviderAndModel: (provider, modelId) => {
      const host = catalog();
      const providerDef = host.selectableProviders.get(provider);
      if (!providerDef) return false;
      dispatch({
        type: "SET_PROVIDER_AND_MODEL_FROM_USER",
        provider,
        modelId,
        providerDef,
        providerModels: host.models.get(provider) ?? null,
        providerPrefs: host.providerPreferences(provider),
      });
      return true;
    },
    setModel: (modelId) => {
      const { provider } = state.form;
      const host = catalog();
      const listed = provider ? host.models.get(provider) : undefined;
      const models = listed?.length ? listed : null;
      dispatch({
        type: "SET_MODEL_FROM_USER",
        modelId,
        availableModels: models,
        providerPrefs: provider ? host.providerPreferences(provider) : undefined,
      });
    },
    applyProfile: (profile) => {
      const provider = profile.provider as AgentProvider;
      const host = catalog();
      const providerDef = host.selectableProviders.get(provider);
      if (!providerDef) {
        const isLoading =
          host.hasSnapshot === false || Boolean(host.resolvableProviders?.has(provider));
        dispatch(
          isLoading
            ? { type: "QUEUE_PENDING_PROFILE_FROM_USER", profile }
            : { type: "CLEAR_PENDING_PROFILE_FROM_USER" },
        );
        return null;
      }
      const previousProvider = state.form.provider;
      dispatch(buildApplyProfileAction(profile, providerDef, host));
      return { profile, previousProvider, form: state.form };
    },
    clearPendingProfile: () => {
      dispatch({ type: "CLEAR_PENDING_PROFILE_FROM_USER" });
    },
    syncInputs: (action) => {
      let next = resolveAgentForm(state, action);
      let applied: AppliedAgentProfile | null = null;
      const pending = next.pendingProfile ?? null;
      if (pending) {
        const active = action.isVisible && action.isCreateFlow;
        const provider = pending.provider as AgentProvider;
        const host = catalog();
        const providerDef = active ? host.selectableProviders.get(provider) : undefined;
        if (providerDef) {
          const previousProvider = next.form.provider;
          next = resolveAgentForm(next, buildApplyProfileAction(pending, providerDef, host));
          applied = { profile: pending, previousProvider, form: next.form };
        } else if (!active || (action.hasSnapshot && !action.allowedProviderMap.has(provider))) {
          next = resolveAgentForm(next, { type: "CLEAR_PENDING_PROFILE_FROM_USER" });
        }
      }
      commit(next);
      return applied;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
