import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { UserComposerAttachment } from "@/attachments/types";
import type { TextReplacement } from "@/composer/types";
import type { DraftAgentControlsProps } from "@/composer/agent-controls";
import type { DraftCommandTarget } from "@/agent-commands";
import {
  useAgentFormState,
  type CreateAgentInitialValues,
  type UseAgentFormStateResult,
} from "@/hooks/use-agent-form-state";
import { useDraftProviderOptions } from "@/hooks/use-draft-provider-options";
import { useKeyedState } from "@/hooks/use-keyed-state";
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
  agentControls: DraftAgentControlsProps;
  commandDraft: DraftCommandTarget;
};

export interface AgentInputDraft {
  textSource: ComposerTextSource;
  editText: (text: string) => void;
  replaceText: (text: string) => void;
  restoreIfEmpty: (draft: DraftInput) => boolean;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  setAttachments: (updater: AttachmentUpdater) => void;
  getRevision: () => number;
  clear: (
    lifecycle: "sent" | "abandoned",
    options?: { preserveCreation?: boolean },
  ) => Promise<void>;
  isHydrated: boolean;
  hydrationError: Error | null;
  retryHydration: () => void;
  attachmentFocusRequestId: number;
  composerState: DraftComposerState | null;
}

type BaseAgentInputDraft = Omit<AgentInputDraft, "composerState">;

function useDraftInputCore(
  draftKey: string,
  creationServerId?: string | null,
): BaseAgentInputDraft {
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
  const [hydrationFailure, setHydrationFailure] = useState<{
    draftKey: string;
    error: Error;
  } | null>(null);
  const hydrationError = hydrationFailure?.draftKey === draftKey ? hydrationFailure.error : null;
  const [hydrationRetry, setHydrationRetry] = useState(0);
  const retryHydration = useCallback(() => setHydrationRetry((revision) => revision + 1), []);
  const textReplacementRevisionRef = useRef(0);
  // The input shows another draft from the first render with its key: a composer that stays
  // mounted never draws the text of the draft it left.
  const initialTextReplacement = useMemo<TextReplacement>(
    () => ({
      kind: "initial",
      key: `${draftKey}:0`,
      documentKey: draftKey,
      text: textSource.getSnapshot(),
    }),
    [draftKey, textSource],
  );
  const [textReplacement, setTextReplacement] = useKeyedState<TextReplacement>(
    draftKey,
    initialTextReplacement,
  );

  const publishTextReplacement = useCallback(
    (kind: "hydrated" | "replace", nextText: string) => {
      textReplacementRevisionRef.current += 1;
      setTextReplacement({
        kind,
        key: `${draftKey}:${textReplacementRevisionRef.current}`,
        documentKey: draftKey,
        text: nextText,
      });
    },
    [draftKey, setTextReplacement],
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
    // Another draft's text is already on screen, as that draft's initial text.
    if (shown.draftKey !== draftKey) return;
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

  const restoreIfEmpty = useCallback(
    (draft: DraftInput) => {
      if (!useDraftStore.getState().restoreDraftInputIfEmpty({ draftKey, draft })) return false;
      if (draft.text.length > 0) publishTextReplacement("replace", draft.text);
      return true;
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

  const getRevision = useCallback(
    () => useDraftStore.getState().getDraftRevision(draftKey),
    [draftKey],
  );

  const clear = useCallback(
    async (lifecycle: "sent" | "abandoned", options?: { preserveCreation?: boolean }) => {
      useDraftStore.getState().clearDraftInput({ draftKey, lifecycle });
      if (lifecycle === "sent") {
        useDraftStore.getState().clearDraftMetadata({ draftKey });
        if (creationServerId && !options?.preserveCreation)
          await useDraftStore
            .getState()
            .clearDraftCreationId({ serverId: creationServerId, draftKey });
      }
    },
    [draftKey, creationServerId],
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
    let loading = false;
    let complete = false;
    const hydrate = async () => {
      if (cancelled || loading || complete) return;
      loading = true;
      setHydrationFailure(null);
      try {
        await useWorkspaceAttachmentsStore.hydrate();
        await useDraftStore.getState().hydrateDraftInput({ draftKey });
        if (!cancelled) {
          const hydratedText = useDraftStore.getState().getDraftInput(draftKey)?.text ?? "";
          publishTextReplacement("hydrated", hydratedText);
          setHydratedDraftKey(draftKey);
          complete = true;
        }
      } catch (error) {
        if (!cancelled)
          setHydrationFailure({
            draftKey,
            error: error instanceof Error ? error : new Error(String(error)),
          });
      } finally {
        loading = false;
      }
    };
    // Another composer or attachment GC may retry the shared context read successfully.
    const unsubscribe = useWorkspaceAttachmentsStore.persist.onFinishHydration(() => {
      void hydrate();
    });
    void hydrate();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [draftKey, hydrationRetry, publishTextReplacement]);

  return {
    textSource,
    editText,
    replaceText,
    restoreIfEmpty,
    textReplacement,
    attachments,
    setAttachments,
    getRevision,
    clear,
    isHydrated,
    hydrationError,
    retryHydration,
    attachmentFocusRequestId,
  };
}

/**
 * Draft text and attachment state for a live agent composer, without the create-agent form state
 * and provider-option subscriptions needed by draft/new-workspace composers.
 */
export function useLiveAgentInputDraft(draftKey: string): AgentInputDraft {
  const baseDraft = useDraftInputCore(draftKey);
  return {
    ...baseDraft,
    composerState: null,
  };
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
  const baseDraft = useDraftInputCore(
    draftKey,
    composerOptions?.initialServerId ?? formState.selectedServerId,
  );

  const metadata = useDraftStore((state) => state.metadataByDraftKey[draftKey] ?? NO_METADATA);
  const setMetadata = useCallback(
    (patch: Record<string, JsonValue>) =>
      useDraftStore.getState().patchDraftMetadata({ draftKey, patch }),
    [draftKey],
  );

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

  const applyDraftAgentProfile = useCallback(
    (profile: Parameters<typeof formState.applyProfileFromUser>[0]) => {
      formState.applyProfileFromUser(profile);
      applyProfileOptions({ provider: profile.provider, options: profile.options });
    },
    [applyProfileOptions, formState],
  );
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
      agentControls: buildDraftAgentControls({
        formState: draftForm,
        effectiveModelId,
        optionControls: draftOptionControls,
        options: draftShownOptions,
        onSetOption: setDraftOption,
        onApplyAgentProfile: applyDraftAgentProfile,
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
    formState,
    metadata,
    setMetadata,
    workingDir,
  ]);

  return {
    ...baseDraft,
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
