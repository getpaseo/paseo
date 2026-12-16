import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { BUILTIN_VIDEO_BOT_ID } from "@getpaseo/protocol/messages";
import type { UserComposerAttachment } from "@/attachments/types";
import { useAgentProfiles } from "@/agent-profiles";
import { materializeAgentProfile } from "@/agent-profiles/internal/materialize-profile";
import type { TextReplacement } from "@/composer/types";
import type { DraftAgentControlsProps } from "@/composer/agent-controls";
import type { DraftCommandTarget } from "@/agent-commands";
import {
  useAgentFormState,
  type CreateAgentInitialValues,
  type UseAgentFormStateResult,
} from "@/hooks/use-agent-form-state";
import { useDraftProviderOptions } from "@/hooks/use-draft-provider-options";
import {
  buildDraftAgentControls,
  resolveDraftKey,
  type DraftKeyInput,
} from "@/composer/draft/input-draft-core";
import {
  buildDraftCommandTarget,
  resolveEffectiveComposerModeId,
  resolveEffectiveComposerModelId,
  resolveEffectiveComposerThinkingOptionId,
  type ProviderSelectionState,
} from "@/provider-selection/provider-selection";
import { findThinkingOptionReplacement } from "@/provider-selection/resolve-agent-form";
import { useDraftStore, type DraftInput } from "@/stores/draft-store";
import { useShallow } from "zustand/shallow";
import type { ComposerTextSource } from "@/composer/text-source";
import { isWeb } from "@/constants/platform";
import {
  buildDraftAgentProfileMetadata,
  buildInitialBotSeed,
  GENERAL_BOT_ID,
  normalizeInitialBotId,
  readActiveDraftAgentProfile,
} from "@/composer/draft/agent-profile";

const NO_METADATA: Record<string, JsonValue> = {};

type AttachmentUpdater =
  | UserComposerAttachment[]
  | ((prev: UserComposerAttachment[]) => UserComposerAttachment[]);

interface AgentInputDraftComposerOptions {
  initialServerId: string | null;
  initialValues?: CreateAgentInitialValues;
  initialProviderOptions?: Record<string, unknown>;
  /** Which composer a plugin's `useComposer()` reports. */
  context?: "draft" | "new-workspace";
  isVisible?: boolean;
  lockedWorkingDir?: string;
  /** A Bot a `/new?botId=` launch opens the draft with; applies only to an untouched draft. */
  initialBotId?: string;
}

interface UseAgentInputDraftInput {
  draftKey: DraftKeyInput;
  composer?: AgentInputDraftComposerOptions;
}

type DraftComposerState = UseAgentFormStateResult & {
  workingDir: string;
  effectiveModeId: string;
  effectiveModelId: string;
  effectiveThinkingOptionId: string;
  providerOptions: Record<string, unknown> | undefined;
  /** What plugins set on the agent this draft creates. */
  metadata: Record<string, JsonValue>;
  activeAgentProfile: ReturnType<typeof readActiveDraftAgentProfile>;
  placeholder: string | null;
  agentControls: DraftAgentControlsProps;
  commandDraft: DraftCommandTarget;
};

export interface AgentInputDraft {
  textSource: ComposerTextSource;
  editText: (text: string) => void;
  replaceText: (text: string) => void;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  setAttachments: (updater: AttachmentUpdater) => void;
  getRevision: () => number;
  clear: (lifecycle: "sent" | "abandoned") => void;
  isHydrated: boolean;
  attachmentFocusRequestId: number;
  composerState: DraftComposerState | null;
}

export function useAgentInputDraft(input: UseAgentInputDraftInput): AgentInputDraft {
  const composerOptions = input.composer ?? null;
  const workingDir = composerOptions?.lockedWorkingDir?.trim() || "";
  const formState = useAgentFormState({
    workingDir,
    serverId: composerOptions?.initialServerId ?? null,
    initialValues: composerOptions?.initialValues,
    isVisible: composerOptions?.isVisible ?? false,
    isCreateFlow: true,
  });
  const draftKey = useMemo(
    () =>
      resolveDraftKey({
        draftKey: input.draftKey,
        selectedServerId: formState.selectedServerId,
      }),
    [formState.selectedServerId, input.draftKey],
  );
  const attachments = useDraftStore(
    useShallow((state) =>
      state.drafts[draftKey]?.lifecycle === "active"
        ? (state.drafts[draftKey].input.attachments ?? [])
        : [],
    ),
  );
  const textSource = useMemo<ComposerTextSource>(
    () => ({
      getSnapshot: () => {
        const record = useDraftStore.getState().drafts[draftKey];
        return record?.lifecycle === "active" ? record.input.text : "";
      },
      subscribe: (listener) =>
        useDraftStore.subscribe((state, previous) => {
          if (
            state.drafts[draftKey]?.input.text !== previous.drafts[draftKey]?.input.text ||
            state.drafts[draftKey]?.lifecycle !== previous.drafts[draftKey]?.lifecycle
          )
            listener();
        }),
    }),
    [draftKey],
  );
  const attachmentFocusRequestId = useDraftStore(
    (state) => state.attachmentFocusRequestByDraftKey[draftKey] ?? 0,
  );
  const [hydratedDraftKey, setHydratedDraftKey] = useState<string | null>(null);
  const isHydrated = hydratedDraftKey === draftKey;
  const textReplacementRevisionRef = useRef(0);
  const [textReplacement, setTextReplacement] = useState<TextReplacement>(() => ({
    kind: "initial",
    key: `${draftKey}:0`,
    text: textSource.getSnapshot(),
  }));

  const publishTextReplacement = useCallback(
    (kind: "hydrated" | "replace", nextText: string) => {
      textReplacementRevisionRef.current += 1;
      setTextReplacement({
        kind,
        key: `${draftKey}:${textReplacementRevisionRef.current}`,
        text: nextText,
      });
    },
    [draftKey],
  );

  const saveDraft = useCallback(
    (update: (draft: DraftInput) => DraftInput) =>
      useDraftStore.getState().updateDraftInput({ draftKey, update }),
    [draftKey],
  );

  // Text another module put in the draft (a plugin writing to a composer that is not on screen)
  // reaches the input the way a rewind restore does.
  const replacementRequest = useDraftStore(
    (state) => state.textReplacementRequestByDraftKey[draftKey] ?? 0,
  );
  const shownReplacementRequestRef = useRef({ draftKey, request: replacementRequest });
  useEffect(() => {
    const shown = shownReplacementRequestRef.current;
    if (shown.draftKey === draftKey && shown.request === replacementRequest) return;
    shownReplacementRequestRef.current = { draftKey, request: replacementRequest };
    publishTextReplacement("replace", textSource.getSnapshot());
  }, [draftKey, publishTextReplacement, replacementRequest, textSource]);

  const editText = useCallback(
    (nextText: string) => {
      if (isWeb) {
        useDraftStore.getState().stageDraftText({ draftKey, text: nextText });
      } else {
        useDraftStore.getState().editDraftText({ draftKey, text: nextText });
      }
    },
    [draftKey],
  );

  const replaceText = useCallback(
    (nextText: string) => {
      useDraftStore.getState().editDraftText({ draftKey, text: nextText });
      publishTextReplacement("replace", nextText);
    },
    [draftKey, publishTextReplacement],
  );

  const setAttachments = useCallback(
    (updater: AttachmentUpdater) => {
      saveDraft((current) => ({
        ...current,
        attachments: typeof updater === "function" ? updater(current.attachments) : updater,
      }));
    },
    [saveDraft],
  );

  const metadata = useDraftStore((state) => state.metadataByDraftKey[draftKey] ?? NO_METADATA);
  const setMetadata = useCallback(
    (patch: Record<string, JsonValue>) =>
      useDraftStore.getState().patchDraftMetadata({ draftKey, patch }),
    [draftKey],
  );
  const { profiles: agentProfiles } = useAgentProfiles(formState.selectedServerId);

  const getRevision = useCallback(
    () => useDraftStore.getState().getDraftRevision(draftKey),
    [draftKey],
  );

  const clear = useCallback(
    (lifecycle: "sent" | "abandoned") => {
      useDraftStore.getState().clearDraftInput({ draftKey, lifecycle });
      if (lifecycle === "sent") useDraftStore.getState().clearDraftMetadata({ draftKey });
    },
    [draftKey],
  );

  useEffect(() => {
    const flush = () => useDraftStore.getState().flushDraftText(draftKey);
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    const canListenForPageHide =
      isWeb && typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (isWeb && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", flushWhenHidden);
    }
    if (canListenForPageHide) {
      window.addEventListener("pagehide", flush);
    }
    return () => {
      if (isWeb && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", flushWhenHidden);
      }
      if (canListenForPageHide) {
        window.removeEventListener("pagehide", flush);
      }
      flush();
    };
  }, [draftKey]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await useDraftStore.getState().hydrateDraftInput({ draftKey });
      if (!cancelled) {
        const hydratedText = useDraftStore.getState().getDraftInput(draftKey)?.text ?? "";
        publishTextReplacement("hydrated", hydratedText);
        setHydratedDraftKey(draftKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [draftKey, publishTextReplacement]);

  const providerSelection = useMemo<ProviderSelectionState>(
    () => ({
      provider: formState.selectedProvider,
      modelId: formState.selectedModel,
      modeId: formState.selectedMode,
      thinkingOptionId: formState.selectedThinkingOptionId,
      availableModels: formState.availableModels,
      modeOptions: formState.modeOptions,
    }),
    [
      formState.availableModels,
      formState.modeOptions,
      formState.selectedMode,
      formState.selectedModel,
      formState.selectedProvider,
      formState.selectedThinkingOptionId,
    ],
  );

  const effectiveModeId = useMemo(
    () => resolveEffectiveComposerModeId(providerSelection, formState.isModelLoading),
    [formState.isModelLoading, providerSelection],
  );

  const effectiveModelId = useMemo(
    () => resolveEffectiveComposerModelId(providerSelection),
    [providerSelection],
  );

  const effectiveThinkingOptionId = useMemo(
    () => resolveEffectiveComposerThinkingOptionId(providerSelection, effectiveModelId),
    [effectiveModelId, providerSelection],
  );

  const {
    optionControls: draftOptionControls,
    options: draftOptions,
    shownOptions: draftShownOptions,
    setOption: setDraftOption,
    retainLegacyUltracode,
    applyProfile: applyProfileOptions,
  } = useDraftProviderOptions({
    serverId: formState.selectedServerId,
    provider: formState.selectedProvider,
    getProvider: formState.getSelectedProvider,
    cwd: workingDir,
    modeId: formState.selectedMode,
    modelId: effectiveModelId,
    thinkingOptionId: effectiveThinkingOptionId,
    initialOptions: composerOptions?.initialProviderOptions,
  });

  const activeAgentProfile = useMemo(
    () => readActiveDraftAgentProfile(agentProfiles, metadata),
    [agentProfiles, metadata],
  );
  // A `/new` launch's Bot owns the draft until the user picks one. The ref reads the
  // latest metadata inside the seeding effects without re-running them on every change.
  const initialBotId = normalizeInitialBotId(composerOptions?.initialBotId);
  const initialBotIdRef = useRef(initialBotId);
  initialBotIdRef.current = initialBotId;
  const metadataProfileId =
    typeof metadata.agentProfileId === "string" ? metadata.agentProfileId : null;

  useEffect(() => {
    // The launch's Bot seeds only an untouched draft. Seeding on every metadata change
    // would undo the user's own model, provider or Bot choice, so the effect reacts to
    // the catalog and the profiles alone.
    if (typeof metadata.agentProfileId === "string" || agentProfiles === null) {
      return;
    }
    const botId = initialBotIdRef.current;
    const profile = botId ? agentProfiles.find((entry) => entry.id === botId) : undefined;
    if (profile) {
      const seed = buildInitialBotSeed({ botId: profile.id, profile });
      formState.applyProfileFromUser(
        materializeAgentProfile({ ...profile, model: seed.modelId ?? "" }),
      );
      applyProfileOptions({ provider: seed.provider, options: seed.options });
      setMetadata(seed.metadata);
      return;
    }
    // No launch Bot: an unset draft defaults to the bundled Video Studio Bot.
    const hasProfiles = agentProfiles.length > 0;
    const videoBot =
      hasProfiles && !botId
        ? agentProfiles.find((entry) => entry.id === BUILTIN_VIDEO_BOT_ID)
        : undefined;
    if (!videoBot) {
      return;
    }
    formState.applyProfileFromUser(materializeAgentProfile(videoBot));
    applyProfileOptions({ provider: videoBot.provider, options: videoBot.options ?? {} });
    const active = readActiveDraftAgentProfile(agentProfiles, {});
    if (active) {
      setMetadata(buildDraftAgentProfileMetadata(active));
    }
  }, [agentProfiles, applyProfileOptions, formState, metadata.agentProfileId, setMetadata]);

  useEffect(() => {
    // A Bot the user picks after mount keeps the draft's options in step with that Bot.
    if (metadataProfileId === null || metadataProfileId === GENERAL_BOT_ID) {
      return;
    }
    const profile = agentProfiles?.find((entry) => entry.id === metadataProfileId);
    if (profile) {
      applyProfileOptions({ provider: profile.provider, options: profile.options ?? {} });
    }
  }, [agentProfiles, applyProfileOptions, metadataProfileId]);

  const applyDraftAgentProfile = useCallback(
    (profile: Parameters<typeof formState.applyProfileFromUser>[0]) => {
      formState.applyProfileFromUser(profile);
      applyProfileOptions({ provider: profile.provider, options: profile.options });
      setMetadata({
        agentProfileId: profile.id ?? GENERAL_BOT_ID,
        botSkills: profile.skills,
      });
    },
    [applyProfileOptions, formState, setMetadata],
  );
  const clearDraftAgentProfile = useCallback(() => {
    // The user picked General: the launch's Bot must not claim the draft again.
    initialBotIdRef.current = null;
    setMetadata({ agentProfileId: GENERAL_BOT_ID, botSkills: null });
  }, [setMetadata]);
  const setDraftThinking = useCallback(
    (thinkingOptionId: string) =>
      formState.setThinkingOptionFromUser(thinkingOptionId, retainLegacyUltracode()),
    [formState, retainLegacyUltracode],
  );

  const commandDraft = useMemo(
    () =>
      buildDraftCommandTarget({
        selection: providerSelection,
        cwd: workingDir,
        effectiveModelId,
        effectiveThinkingOptionId,
        providerOptions: draftOptions,
      }),
    [effectiveModelId, effectiveThinkingOptionId, draftOptions, providerSelection, workingDir],
  );

  const composerState = useMemo<DraftComposerState | null>(() => {
    if (!composerOptions) {
      return null;
    }

    // COMPAT(claudeUltracodePreference): added in v0.17.0, remove after 2027-05-18.
    const draftForm = {
      ...formState,
      selectedThinkingOptionId:
        findThinkingOptionReplacement(
          formState.availableThinkingOptions,
          formState.selectedThinkingOptionId,
        ) ?? formState.selectedThinkingOptionId,
      setThinkingOptionFromUser: setDraftThinking,
    };
    return {
      ...draftForm,
      workingDir,
      effectiveModeId,
      effectiveModelId,
      effectiveThinkingOptionId,
      providerOptions: draftOptions,
      metadata,
      activeAgentProfile,
      placeholder: activeAgentProfile?.placeholder ?? null,
      agentControls: buildDraftAgentControls({
        formState: draftForm,
        effectiveModelId,
        optionControls: draftOptionControls,
        options: draftShownOptions,
        onSetOption: setDraftOption,
        onApplyAgentProfile: applyDraftAgentProfile,
        onClearAgentProfile: clearDraftAgentProfile,
        selectedAgentProfileId: activeAgentProfile?.id ?? null,
        shouldRecordAgentProfileUserSelection:
          typeof metadata.agentProfileId === "string" && activeAgentProfile !== null,
        context: composerOptions.context ?? "draft",
        metadata,
        onSetMetadata: setMetadata,
      }),
      commandDraft,
    };
  }, [
    commandDraft,
    composerOptions,
    effectiveModeId,
    effectiveModelId,
    effectiveThinkingOptionId,
    draftOptionControls,
    draftOptions,
    draftShownOptions,
    setDraftOption,
    setDraftThinking,
    applyDraftAgentProfile,
    clearDraftAgentProfile,
    activeAgentProfile,
    formState,
    metadata,
    setMetadata,
    workingDir,
  ]);

  return {
    textSource,
    editText,
    replaceText,
    textReplacement,
    attachments,
    setAttachments,
    getRevision,
    clear,
    isHydrated,
    attachmentFocusRequestId,
    composerState,
  };
}

export const __private__ = {
  resolveDraftKey,
  resolveEffectiveComposerModeId,
  resolveEffectiveComposerModelId,
  resolveEffectiveComposerThinkingOptionId,
  buildDraftCommandTarget,
  buildDraftAgentControls,
};
