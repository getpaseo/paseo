import { isWorkspaceAttachment } from "@/attachments/workspace-attachment-utils";
import { DraftHydrationError } from "./hydration-error";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { ComposerOptionControls } from "@/agent-controls/option-controls";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { Keyboard, StyleSheet as RNStyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useChatColumnRailPadding } from "@/chat-rail";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import invariant from "tiny-invariant";
import { Composer } from "@/composer";
import type { DictationTarget } from "@/dictation";
import { useReturnToPaneTab } from "@/panels/use-return-to-pane-tab";
import { type ComposerEditingSession, useComposerFullscreen } from "@/composer/editing-session";
import { ComposerImportPill } from "@/composer/draft/import-pill";
import { COMPOSER_PILL_CLEARANCE } from "@/composer/pill-styles";
import { retireHandedOffSource } from "@/screens/new-workspace/background-handoff";
import { keepCurrentSelectedReviews } from "@/composer/attachments/workspace-cleanup";
import { useClearSentAttachments } from "@/composer/attachments/workspace";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import type { CreateAgentInitialValues } from "@/hooks/use-agent-form-state";
import { useDraftAgentCreateFlow, type DraftCreateAttempt } from "@/composer/draft/create-flow";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { buildWorkspaceDraftAgentConfig } from "@/screens/workspace/workspace-draft-agent-config";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import {
  retireDraftCreation,
  prepareDraftCreation,
  claimDraftCreation,
} from "@/stores/draft-store";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import type { Agent } from "@/stores/session-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import { prepareImageAttachmentsForSend } from "@/attachments/service";
import { shouldAutoFocusWorkspaceDraftComposer } from "@/screens/workspace/workspace-draft-pane-focus";
import {
  resolveDraftWorkingDirectory,
  shouldAllowEmptyDraftText,
  validateDraftSubmission,
} from "@/composer/draft/workspace-tab-core";
import { DRAFT_CAPABILITIES } from "@/composer/draft/timeline";
import type { AgentSnapshotPayload, CreationSnapshot } from "@getpaseo/protocol/messages";
import type {
  DaemonClient,
  CreateAgentRequestOptions,
} from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata, WorkspaceComposerAttachment } from "@/attachments/types";
import {
  buildWorkspaceAttachmentScopeKey,
  buildDraftWorkspaceAttachmentScopeKey,
  collectWorkspaceAttachmentsForScopes,
  useDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { COMPACT_CONTENT_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import {
  buildWorkspaceTabPersistenceKey,
  type WorkspaceDraftTabSetup,
} from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";
import { openWorkspaceChanges } from "@/workspace-tabs/open-supporting-view";
import { useSettings } from "@/hooks/use-settings";
import { draftCreations } from "@/composer/draft/creation-attempts";
import {
  splitComposerAttachmentsForSubmit,
  resolveComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import { useSessionStore } from "@/stores/session-store";

interface AutoSubmitConfig {
  provider: string;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown>;
  systemPrompt: string | null;
}

function resolveAutoSubmitConfig(
  pending: {
    provider: string;
    modeId?: string | null;
    model?: string | null;
    thinkingOptionId?: string | null;
    providerOptions?: Record<string, unknown>;
    systemPrompt?: string | null;
  } | null,
): AutoSubmitConfig | null {
  if (!pending) return null;
  return {
    provider: pending.provider,
    modeId: pending.modeId ?? null,
    model: pending.model ?? null,
    thinkingOptionId: pending.thinkingOptionId ?? null,
    providerOptions: pending.providerOptions ?? {},
    systemPrompt: pending.systemPrompt ?? null,
  };
}

function resolveDraftModeIdOverride(input: {
  autoSubmitConfig: AutoSubmitConfig | null;
  effectiveModeId: string;
}): { modeId: string } | Record<string, never> {
  const { autoSubmitConfig, effectiveModeId } = input;
  if (autoSubmitConfig?.modeId) {
    return { modeId: autoSubmitConfig.modeId };
  }
  if (effectiveModeId !== "") {
    return { modeId: effectiveModeId };
  }
  return {};
}

function resolveDraftModeId(input: {
  autoSubmitConfig: AutoSubmitConfig | null;
  effectiveModeId: string;
}): string | null {
  const { autoSubmitConfig, effectiveModeId } = input;
  if (autoSubmitConfig?.modeId !== undefined) {
    return autoSubmitConfig.modeId;
  }
  if (effectiveModeId !== "") {
    return effectiveModeId;
  }
  return null;
}

function resolveDraftCreateConfig(input: {
  provider: string;
  cwd: string;
  autoSubmitConfig: AutoSubmitConfig | null;
  composerState: {
    effectiveModeId: string;
    effectiveModelId: string | null;
    effectiveThinkingOptionId: string | null;
    selectedSystemPrompt: string;
    providerOptions: Record<string, unknown> | undefined;
  };
}) {
  const { provider, cwd, autoSubmitConfig, composerState } = input;
  const modeIdOverride = resolveDraftModeIdOverride({
    autoSubmitConfig,
    effectiveModeId: composerState.effectiveModeId,
  });
  return buildWorkspaceDraftAgentConfig({
    provider,
    cwd,
    ...modeIdOverride,
    model: autoSubmitConfig?.model ?? (composerState.effectiveModelId || undefined),
    thinkingOptionId:
      autoSubmitConfig?.thinkingOptionId ?? (composerState.effectiveThinkingOptionId || undefined),
    providerOptions: autoSubmitConfig?.providerOptions ?? composerState.providerOptions,
    systemPrompt:
      autoSubmitConfig?.systemPrompt ?? (composerState.selectedSystemPrompt || undefined),
  });
}

interface CompletedDraftStart {
  agent: AgentSnapshotPayload;
  creationId: string;
  context: readonly WorkspaceComposerAttachment[];
}

async function submitDraftCreateRequest(input: {
  draftStoreKey: string;
  serverId: string;
  draftId: string;
  tabId: string;
  attempt: { clientMessageId: string; workspaceContext?: readonly WorkspaceComposerAttachment[] };
  text: string;
  images?: AttachmentMetadata[];
  attachments?: unknown;
  cwd: string;
  client: DaemonClient | null;
  workspaceDirectory: string | null;
  workspaceId: string | null;
  autoSubmitConfig: AutoSubmitConfig | null;
  composerState: {
    selectedProvider: string | null;
    effectiveModeId: string;
    effectiveModelId: string | null;
    effectiveThinkingOptionId: string | null;
    selectedSystemPrompt: string;
    providerOptions: Record<string, unknown> | undefined;
    metadata: Record<string, JsonValue>;
  };
  hostDisconnectedMessage: string;
  selectModelMessage: string;
}): Promise<{ agentId: string | null; result: CompletedDraftStart }> {
  const {
    attempt,
    text,
    images,
    attachments,
    cwd,
    client,
    workspaceDirectory,
    workspaceId,
    autoSubmitConfig,
    composerState,
  } = input;

  invariant(workspaceDirectory, "Workspace directory is required");
  invariant(workspaceId, "Workspace id is required");
  if (!client) {
    throw new Error(input.hostDisconnectedMessage);
  }

  const provider = autoSubmitConfig?.provider ?? composerState.selectedProvider;
  if (!provider) {
    throw new Error(input.selectModelMessage);
  }
  const config = resolveDraftCreateConfig({
    provider,
    cwd,
    autoSubmitConfig,
    composerState,
  });

  const metadata = { ...composerState.metadata };
  const creationDraftId = await prepareDraftCreation({
    serverId: input.serverId,
    draftKey: input.draftStoreKey,
    proposedId: input.draftId,
  });
  const attachmentsArray = Array.isArray(attachments) ? attachments : [];
  const imagePayload = await prepareImageAttachmentsForSend({
    client,
    images,
    reuseUpload: (image, upload) =>
      draftCreations.imageUpload({
        serverId: input.serverId,
        draftId: creationDraftId,
        image,
        upload,
      }),
  });
  const mergedAttachments = [...attachmentsArray, ...(imagePayload.attachments ?? [])];
  const request = {
    config,
    workspaceId,
    initialPrompt: text,
    clientMessageId: attempt.clientMessageId,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(imagePayload.images ? { images: imagePayload.images } : {}),
    ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
  };
  let workspaceContext = attempt.workspaceContext;
  const format = resolveComposerAttachmentSubmitFormat({
    supportsForgeAttachments:
      useSessionStore.getState().sessions[input.serverId]?.serverInfo?.features?.forgeSearch ===
      true,
  });
  const result = await submitAgentWithWorkspaceReceipt({
    rebuildRequest: () => {
      if (!workspaceContext) return request;
      const original = splitComposerAttachmentsForSubmit([...workspaceContext], {
        format,
      }).attachments.map((attachment) => JSON.stringify(attachment));
      const current = collectWorkspaceAttachmentsForScopes({
        attachmentsByScope: useWorkspaceAttachmentsStore.getState().attachmentsByScope,
        scopeKeys: [
          buildDraftWorkspaceAttachmentScopeKey(input.draftId),
          buildWorkspaceAttachmentScopeKey({ serverId: input.serverId, workspaceId, cwd }),
        ],
      });
      workspaceContext = keepCurrentSelectedReviews({ selected: workspaceContext, current });
      const preserved = mergedAttachments.filter((attachment) => {
        const index = original.indexOf(JSON.stringify(attachment));
        if (index === -1) return true;
        original.splice(index, 1);
        return false;
      });
      const corrected = [
        ...preserved,
        ...splitComposerAttachmentsForSubmit([...workspaceContext], { format }).attachments,
      ];
      return { ...request, attachments: corrected.length ? corrected : undefined };
    },
    persistConfig: async () => {
      const workspaceKey = buildWorkspaceTabPersistenceKey({
        serverId: input.serverId,
        workspaceId,
      });
      if (!workspaceKey) throw new Error("Workspace identity is required");
      await useWorkspaceLayoutStore
        .getState()
        .checkpointDraftSetup(workspaceKey, input.tabId, input.draftId, {
          provider: config.provider,
          cwd: config.cwd,
          modeId: config.modeId ?? null,
          model: config.model ?? null,
          thinkingOptionId: config.thinkingOptionId ?? null,
          providerOptions: config.providerOptions ?? {},
          systemPrompt: config.systemPrompt ?? null,
        });
      if (workspaceContext) {
        await useWorkspaceAttachmentsStore.checkpointDraftContext({
          draftId: input.draftId,
          attachments: workspaceContext,
          workspaceScopeKey: buildWorkspaceAttachmentScopeKey({
            serverId: input.serverId,
            workspaceId,
            cwd,
          }),
        });
      } else {
        await useWorkspaceAttachmentsStore.checkpoint();
      }
    },
    serverId: input.serverId,
    draftId: creationDraftId,
    workspaceId,
    request,
    client,
    draftStoreKey: input.draftStoreKey,
    contextDraftId: input.draftId,
  });

  return {
    agentId: result.id,
    result: { agent: result, creationId: creationDraftId, context: workspaceContext ?? [] },
  };
}

async function submitAgentWithWorkspaceReceipt(input: {
  draftStoreKey: string;
  contextDraftId: string;
  persistConfig: () => Promise<void>;
  rebuildRequest: () => CreateAgentRequestOptions;
  serverId: string;
  draftId: string;
  workspaceId: string;
  request: CreateAgentRequestOptions;
  client: DaemonClient;
}): Promise<AgentSnapshotPayload> {
  let allowsReviewEdits = false;
  const allowReviewEdits = () => {
    allowsReviewEdits = true;
    useWorkspaceAttachmentsStore.getState().allowDraftReviewEdits({
      draftId: input.contextDraftId,
      workspaceScopeKey: buildWorkspaceAttachmentScopeKey({
        serverId: input.serverId,
        workspaceId: input.workspaceId,
        cwd: "",
      }),
    });
  };
  const onSnapshot = (snapshot: CreationSnapshot) => {
    if (snapshot.phase === "failed" && snapshot.outcomeUnknown === false) allowReviewEdits();
  };
  try {
    const reconciled = await draftCreations.reconcileWorkspace({
      serverId: input.serverId,
      draftId: input.draftId,
      workspaceId: input.workspaceId,
      request: input.request,
      onConclusiveFailure: allowReviewEdits,
      observe: (kind, key, onEvent) =>
        input.client.waitForCreation(kind, key, (snapshot) => {
          if (onEvent(snapshot)) onSnapshot(snapshot);
        }),
    });
    const request = allowsReviewEdits ? input.rebuildRequest() : input.request;
    return (
      reconciled ??
      (await draftCreations.submit({
        serverId: input.serverId,
        draftId: input.draftId,
        kind: "agent",
        onEvent: onSnapshot,
        onAdmitted: async () => {
          await claimDraftCreation({
            serverId: input.serverId,
            draftKey: input.draftStoreKey,
            expectedId: input.draftId,
          });
          await input.persistConfig();
        },
        request,
        send: (options) => input.client.createAgent({ ...request, ...options }),
      }))
    );
  } catch (error) {
    if (allowsReviewEdits) {
      await useWorkspaceAttachmentsStore.checkpoint().catch((storageError) => {
        console.warn("[WorkspaceDraft] Could not save editable review feedback", storageError);
      });
    }
    throw error;
  }
}

function buildDraftAgentSnapshot(input: {
  attempt: { timestamp: Date };
  serverId: string;
  tabId: string;
  workspaceDirectory: string | null;
  autoSubmitConfig: AutoSubmitConfig | null;
  composerState: {
    effectiveModelId: string | null;
    effectiveThinkingOptionId: string | null;
    effectiveModeId: string;
    selectedProvider: string | null;
    agentControls: { optionControls?: ComposerOptionControls };
  };
  selectModelMessage: string;
}): Agent {
  const { attempt, serverId, tabId, workspaceDirectory, autoSubmitConfig, composerState } = input;
  invariant(workspaceDirectory, "Workspace directory is required");
  const now = attempt.timestamp;
  const model = autoSubmitConfig?.model ?? (composerState.effectiveModelId || null);
  const thinkingOptionId =
    autoSubmitConfig?.thinkingOptionId ?? (composerState.effectiveThinkingOptionId || null);
  const modeId = resolveDraftModeId({
    autoSubmitConfig,
    effectiveModeId: composerState.effectiveModeId,
  });
  const provider = autoSubmitConfig?.provider ?? composerState.selectedProvider;
  if (!provider) {
    throw new Error(input.selectModelMessage);
  }
  return {
    serverId,
    id: tabId,
    provider,
    status: "running",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    lastActivityAt: now,
    capabilities: DRAFT_CAPABILITIES,
    currentModeId: modeId,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: { provider, sessionId: null, model, modeId },
    title: "Agent",
    cwd: workspaceDirectory,
    model,
    options: composerState.agentControls.optionControls?.options,
    controls: composerState.agentControls.optionControls?.controls,
    thinkingOptionId,
    parentAgentId: null,
    labels: {},
  };
}

function buildDraftInitialValues(input: {
  initialSetup: WorkspaceDraftTabSetup | null;
}): CreateAgentInitialValues | undefined {
  if (!input.initialSetup) return undefined;
  return {
    provider: input.initialSetup.provider,
    modeId: input.initialSetup.modeId,
    model: input.initialSetup.model,
    thinkingOptionId: input.initialSetup.thinkingOptionId,
    systemPrompt: input.initialSetup.systemPrompt,
  };
}

interface WorkspaceDraftComposerProps {
  workspace: WorkspaceRef;
  tabId: string;
  draftId: string;
  initialSetup?: WorkspaceDraftTabSetup;
  isPaneFocused: boolean;
  editingSession: ComposerEditingSession;
  onCreated: (snapshot: AgentSnapshotPayload) => void;
  onOpenImportSheet?: () => void;
}

function resolveImportPillPress(
  onOpenImportSheet: (() => void) | undefined,
  isSubmitting: boolean,
): (() => void) | null {
  if (isSubmitting) {
    return null;
  }
  return onOpenImportSheet ?? null;
}

/**
 * Creates the agent from the draft's first prompt. The conversation panel shows that prompt in
 * the timeline from the create-flow store while the agent is created.
 */
export function WorkspaceDraftComposer({
  workspace,
  tabId,
  draftId,
  initialSetup = undefined,
  isPaneFocused,
  editingSession,
  onCreated,
  onOpenImportSheet,
}: WorkspaceDraftComposerProps) {
  const { serverId, workspaceId } = workspace;
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const workspaceFields = useWorkspaceFields(serverId, workspaceId, (w) => ({
    workspaceDirectory: w.workspaceDirectory,
    id: w.id,
  }));
  const workspaceDirectory = workspaceFields?.workspaceDirectory || null;
  const draftSetup = initialSetup ?? null;
  const draftWorkingDirectory = resolveDraftWorkingDirectory({
    workspaceDirectory,
    initialSetup: draftSetup,
  });
  const draftInitialValues = buildDraftInitialValues({
    initialSetup: draftSetup,
  });
  const draftStoreKey = useMemo(
    () =>
      buildDraftStoreKey({
        serverId,
        agentId: tabId,
        draftId,
      }),
    [draftId, serverId, tabId],
  );
  const returnToTab = useReturnToPaneTab();
  const dictationTarget = useMemo<DictationTarget>(
    () => ({ key: draftStoreKey, sendsTo: draftStoreKey, open: returnToTab }),
    [draftStoreKey, returnToTab],
  );
  const draftInput = useAgentInputDraft({
    draftKey: draftStoreKey,
    composer: {
      initialServerId: serverId,
      initialValues: draftInitialValues,
      initialProviderOptions: draftSetup?.providerOptions,
      isVisible: true,
      lockedWorkingDir: draftWorkingDirectory ?? undefined,
    },
  });
  const composerState = draftInput.composerState;
  if (!composerState) {
    throw new Error("Workspace draft composer state is required");
  }

  const pendingAutoSubmit = useWorkspaceDraftSubmissionStore((state) => {
    const pending = state.pendingByDraftId[draftId] ?? null;
    return pending?.serverId === serverId && pending.workspaceId === workspaceId ? pending : null;
  });
  const pendingCreateAttempt = useCreateFlowStore((state) => {
    const pending = state.pendingByDraftId[draftId] ?? null;
    return pending?.serverId === serverId && pending.lifecycle === "active" ? pending : null;
  });
  const consumePendingAutoSubmit = useWorkspaceDraftSubmissionStore(
    (state) => state.consumePending,
  );
  const autoSubmitConfig = resolveAutoSubmitConfig(pendingAutoSubmit);
  const initialCreateAttempt = useMemo<DraftCreateAttempt | null>(() => {
    if (!pendingCreateAttempt) {
      return null;
    }
    return {
      clientMessageId: pendingCreateAttempt.clientMessageId,
      text: pendingCreateAttempt.text,
      timestamp: new Date(pendingCreateAttempt.timestamp),
      ...(pendingCreateAttempt.images && pendingCreateAttempt.images.length > 0
        ? { images: pendingCreateAttempt.images }
        : {}),
      ...(pendingCreateAttempt.attachments && pendingCreateAttempt.attachments.length > 0
        ? { attachments: pendingCreateAttempt.attachments }
        : {}),
    };
  }, [pendingCreateAttempt]);
  const allowsEmptyAutoSubmit = pendingAutoSubmit?.allowEmptyText === true;
  const isCompactFormFactor = useIsCompactFormFactor();
  const railPadding = useChatColumnRailPadding();
  const isComposerFullscreen = useComposerFullscreen(editingSession);
  const { onLayout: onInputAreaLayout, isBelow: isCompactComposerLayout } = useContainerWidthBelow(
    COMPACT_CONTENT_WIDTH,
    { initialIsBelow: isCompactFormFactor },
  );
  const workspaceAttachmentScopeKey = useWorkspaceAttachmentScopeKey({
    serverId,
    cwd: composerState.workingDir,
    workspaceId,
  });
  const draftAttachmentScopeKey = useDraftWorkspaceAttachmentScopeKey(draftId);
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const attachmentScopeKeys = useMemo(
    () => [draftAttachmentScopeKey, workspaceAttachmentScopeKey].filter(Boolean),
    [draftAttachmentScopeKey, workspaceAttachmentScopeKey],
  );
  const clearSentAttachments = useClearSentAttachments(attachmentScopeKeys);
  const clearWorkspaceAttachments = useWorkspaceAttachmentsStore(
    (state) => state.clearWorkspaceAttachments,
  );
  const handleOpenWorkspaceAttachment = useCallback(
    (attachment: WorkspaceComposerAttachment) => {
      if (attachment.kind !== "review") {
        return;
      }
      openWorkspaceChanges({
        isCompact: isCompactFormFactor,
        workspaceKey: workspace.key,
        preferences: openInSidePane,
      });
    },
    [isCompactFormFactor, openInSidePane, workspace.key],
  );

  const {
    formErrorMessage,
    dismissFormError,
    isSubmitting,
    handleCreateFromInput,
    continueCreateFromAttempt,
  } = useDraftAgentCreateFlow<Agent, CompletedDraftStart>({
    draftId,
    getPendingServerId: () => serverId,
    initialAttempt: initialCreateAttempt,
    allowEmptyText: allowsEmptyAutoSubmit,
    validateBeforeSubmit: ({ text, attachments }) => {
      if (!draftInput.isHydrated) return t("common.loading");
      const allowsEmptyDraftText = shouldAllowEmptyDraftText({
        allowsEmptyAutoSubmit,
        attachments,
      });
      return validateDraftSubmission({
        text,
        allowsEmptyAutoSubmit: allowsEmptyDraftText,
        composerState,
        autoSubmitConfig,
        workspaceDirectory: draftWorkingDirectory,
        isConnected,
      });
    },
    onBeforeSubmit: async () => {
      await composerState.persistFormPreferences();
      if (isWeb) {
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
      Keyboard.dismiss();
    },
    buildDraftAgent: (attempt) =>
      buildDraftAgentSnapshot({
        attempt,
        serverId,
        tabId,
        workspaceDirectory: draftWorkingDirectory,
        autoSubmitConfig,
        composerState,
        selectModelMessage: t("workspaceSetup.errors.selectModel"),
      }),
    createRequest: async ({ attempt, text, images, attachments, cwd }) => {
      if (pendingAutoSubmit?.agentCreation) {
        const result = await pendingAutoSubmit.agentCreation.result;
        return {
          agentId: result.id,
          result: {
            agent: result,
            creationId: draftId,
            context: pendingAutoSubmit.attachments.filter(isWorkspaceAttachment),
          },
        };
      }
      return submitDraftCreateRequest({
        tabId,
        draftStoreKey,
        serverId,
        draftId,
        attempt,
        text,
        images,
        attachments,
        cwd,
        client,
        workspaceDirectory: draftWorkingDirectory,
        workspaceId: workspaceFields?.id ?? null,
        autoSubmitConfig,
        composerState,
        hostDisconnectedMessage: t("workspace.terminal.hostDisconnected"),
        selectModelMessage: t("workspaceSetup.errors.selectModel"),
      });
    },
    onCreateSuccess: async ({ result }) => {
      const cleanUp = async () => {
        await retireDraftCreation(
          {
            serverId,
            draftKey: draftStoreKey,
            expectedId: result.creationId,
          },
          (store) => {
            store.clearDraftInput({ draftKey: draftStoreKey, lifecycle: "sent" });
            store.clearDraftMetadata({ draftKey: draftStoreKey });
            clearSentAttachments(result.context);
            clearWorkspaceAttachments({ scopeKey: draftAttachmentScopeKey });
            useWorkspaceDraftSubmissionStore.getState().clearDraftSetup({ draftId });
          },
        );
        await retireHandedOffSource(serverId, result.creationId);
      };
      try {
        await cleanUp();
      } catch (error) {
        console.warn("[WorkspaceDraft] Could not retire completed creation", error);
        void cleanUp().catch((retryError) =>
          console.warn("[WorkspaceDraft] Cleanup retry failed", retryError),
        );
      }
      onCreated(result.agent);
    },
  });
  const composerError = useMemo(
    () => (formErrorMessage ? { message: formErrorMessage, dismiss: dismissFormError } : null),
    [dismissFormError, formErrorMessage],
  );
  const isReadyForPendingAutoSubmit = Boolean(
    pendingAutoSubmit &&
    draftInput.isHydrated &&
    draftWorkingDirectory &&
    client &&
    !composerState.isModelLoading,
  );
  const autoSubmitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isReadyForPendingAutoSubmit) {
      return;
    }
    const submitKey = `${workspace.key}:${draftId}`;
    if (autoSubmitKeyRef.current === submitKey) {
      return;
    }
    const submission = consumePendingAutoSubmit({ serverId, workspaceId, draftId });
    if (!submission) {
      return;
    }
    autoSubmitKeyRef.current = submitKey;
    const preparedAttempt =
      initialCreateAttempt?.clientMessageId === submission.clientMessageId
        ? initialCreateAttempt
        : null;
    const createPromise = preparedAttempt
      ? continueCreateFromAttempt({
          attempt: preparedAttempt,
          cwd: submission.cwd,
        })
      : handleCreateFromInput({
          text: submission.text,
          attachments: submission.attachments,
          cwd: submission.cwd,
        });
    void createPromise.catch(() => {
      autoSubmitKeyRef.current = null;
    });
  }, [
    continueCreateFromAttempt,
    consumePendingAutoSubmit,
    draftId,
    handleCreateFromInput,
    initialCreateAttempt,
    isReadyForPendingAutoSubmit,
    serverId,
    workspace.key,
    workspaceId,
  ]);

  const focusInputRef = useRef<(() => void) | null>(null);

  const handleFocusInputCallback = useCallback((focus: () => void) => {
    focusInputRef.current = focus;
  }, []);

  const handleDropdownCloseFocus = useCallback(() => {
    focusInputRef.current?.();
  }, []);
  const importPillPress = resolveImportPillPress(onOpenImportSheet, isSubmitting);
  const composerAgentControls = useMemo(
    () => ({
      ...composerState.agentControls,
      onDropdownClose: handleDropdownCloseFocus,
      disabled: isSubmitting,
    }),
    [composerState.agentControls, handleDropdownCloseFocus, isSubmitting],
  );
  return (
    <View style={animatedStaticStyles.inputAreaWrapper} onLayout={onInputAreaLayout}>
      {importPillPress && !isComposerFullscreen ? (
        <View
          style={[
            styles.importPillRow,
            isCompactFormFactor ? styles.importPillRowCompact : styles.importPillRowWide,
            railPadding,
          ]}
        >
          <View style={styles.importPillContent}>
            <ComposerImportPill onPress={importPillPress} />
          </View>
        </View>
      ) : null}
      <DraftHydrationError draft={draftInput} />
      <Composer
        agentId={tabId}
        serverId={serverId}
        dictationTarget={dictationTarget}
        workspaceId={workspaceId}
        isPaneFocused={isPaneFocused}
        submitBehavior="preserve-and-lock"
        onSubmitMessage={handleCreateFromInput}
        isSubmitLoading={isSubmitting || !draftInput.isHydrated}
        blurOnSubmit={true}
        textSource={draftInput.textSource}
        onChangeText={draftInput.editText}
        textReplacement={draftInput.textReplacement}
        attachments={draftInput.attachments}
        attachmentScopeKeys={attachmentScopeKeys}
        onOpenWorkspaceAttachment={handleOpenWorkspaceAttachment}
        onChangeAttachments={draftInput.setAttachments}
        cwd={composerState.workingDir}
        getDraftRevision={draftInput.getRevision}
        clearDraft={draftInput.clear}
        editingSession={editingSession}
        autoFocus={shouldAutoFocusWorkspaceDraftComposer({ isPaneFocused, isSubmitting })}
        autoFocusKey={String(draftInput.attachmentFocusRequestId)}
        onFocusInput={handleFocusInputCallback}
        commandDraft={composerState.commandDraft}
        agentControls={composerAgentControls}
        isCompactLayout={isCompactComposerLayout}
        error={composerError}
      />
    </View>
  );
}

const animatedStaticStyles = RNStyleSheet.create({
  inputAreaWrapper: {
    width: "100%",
    flexShrink: 1,
    // Content-sized inline; fills the dock's fullscreen slot.
    flexGrow: 1,
  },
});

const styles = StyleSheet.create((theme) => ({
  importPillRow: {
    width: "100%",
    paddingHorizontal: theme.spacing[4],
    alignItems: "center",
  },
  importPillRowCompact: {
    paddingTop: COMPOSER_PILL_CLEARANCE.compact,
    paddingBottom: COMPOSER_PILL_CLEARANCE.compact,
  },
  importPillRowWide: {
    paddingTop: COMPOSER_PILL_CLEARANCE.wide,
    paddingBottom: COMPOSER_PILL_CLEARANCE.wide,
  },
  importPillContent: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
  },
}));
