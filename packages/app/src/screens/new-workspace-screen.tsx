import { workspaceDraftSetups } from "@/stores/workspace-draft-setup-persistence";
import { DraftHydrationError } from "@/composer/draft/hydration-error";
import { useAddHost } from "@/hosts/add-host";
import type { CreateWorkspaceRequestOptions } from "@getpaseo/client/internal/daemon-client";
import { draftCreations } from "@/composer/draft/creation-attempts";
import {
  checkpointHandedOffDraft,
  handoffDraftRevision,
  flushDraftPersistStorage,
  prepareDraftCreation,
  claimDraftCreation,
  useDraftStore,
} from "@/stores/draft-store";
import type { AgentSnapshotPayload, CreationSnapshot } from "@getpaseo/protocol/messages";
import { prepareImageAttachmentsForSend } from "@/attachments/service";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useIsFocused } from "expo-router/react-navigation";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { createNameId } from "mnemonic-id";
import { useQueryClient } from "@tanstack/react-query";
import { useHostQuery } from "@/data/host-query";
import { Composer } from "@/composer";
import { ComposerDock } from "@/composer/dock";
import { ScrollView } from "@/components/ui/scroll-view";
import { useComposerEditingSession, useComposerFullscreen } from "@/composer/editing-session";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import {
  resolveComposerAttachmentSubmitFormat,
  splitComposerAttachmentsForSubmit,
} from "@/composer/attachments/submit";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import { MenuHeader } from "@/components/headers/menu-header";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import { useForgeSearchQuery } from "@/git/use-forge-search-query";
import { getForgePresentation } from "@/git/forge";
import { useCheckoutPrStatusQuery } from "@/git/use-pr-status-query";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { ensureCheckoutStatus } from "@/git/checkout-status-cache";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { resolveTerminalProfiles } from "@getpaseo/protocol/terminal-profiles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import {
  parseLaunchTarget,
  resolveLaunchTarget,
  type LaunchTarget,
} from "@/new-workspace-launch/target";
import {
  useTerminalComposerState,
  useTerminalComposerText,
} from "@/new-workspace-launch/composer-state";
import { getActiveTerminalDefaultColors } from "@/utils/terminal-default-colors";
import { runCreateTerminalWorkspace } from "./new-workspace-terminal";
import {
  useHostRuntimeClient,
  useHostRuntimeConnectionStatuses,
  useHostRuntimeIsConnected,
  useHosts,
  type HostRuntimeConnectionStatus,
} from "@/runtime/host-runtime";
import { useHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import type { HostProfile } from "@/types/host-connection";
import {
  navigateToWorkspace,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import {
  normalizeWorkspaceDescriptor,
  useSessionStore,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { userAttachmentsOnly } from "@/attachments/workspace-attachment-utils";
import {
  buildDraftStoreKey,
  buildNewWorkspaceDraftKey,
  buildNewWorkspaceTerminalDraftKey,
  generateDraftId,
} from "@/stores/draft-keys";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { isActiveCreateFlowForDraft, useCreateFlowStore } from "@/stores/create-flow-store";
import {
  useWorkspaceDraftSubmissionStore,
  type PendingWorkspaceDraftSetup,
} from "@/stores/workspace-draft-submission-store";
import { useActionHandler, useActionScope } from "@/actions";
import { useFormPreferences } from "@/hooks/use-form-preferences";
import type { CreateAgentInitialValues } from "@/hooks/use-agent-form-state";
import { toErrorMessage } from "@/utils/error-messages";
import {
  getHostProjectId,
  getWorktreeSupportForHostProject,
  hostProjectFromRoute,
  hostProjectFromWorkspace,
  resolveHostProjectCandidate,
  useHostProjects,
  type HostProjectListItem,
} from "@/projects/host-projects";
import { useProjectIcons } from "@/projects/icons";
import type { ComposerAttachment } from "@/attachments/types";
import {
  useDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import type { MessagePayload } from "@/composer/types";
import type { UserComposerAttachment } from "@/attachments/types";
import type { AgentAttachment, ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import { WorkspaceDraftTabSetupStorageSchema } from "@/stores/workspace-layout-storage";
import type { WorkspaceDraftTabSetup, WorkspaceTabTarget } from "@/workspace-tabs/model";
import { isEmptyWorkspaceSubmission, runCreateEmptyWorkspace } from "./new-workspace-empty";
import {
  getWorkspaceNamingAttachments,
  remapDraftCwdToWorkspace,
} from "./new-workspace-fork-context";
import {
  buildPickerOptionData,
  defaultBasePickerItem,
  pickerItemLabel,
  pickerItemToCheckoutRequest,
  type BranchPickerDetail,
  type PickerCheckoutRequest,
  type PickerItem,
  type PickerOptionData,
} from "./new-workspace-picker-item";
import {
  clearPickerPrAttachmentForTargetChange,
  syncPickerPrAttachment,
} from "./new-workspace-picker-state";
import {
  PluginNewWorkspaceItems,
  type NewWorkspaceItemsScreen,
} from "@/plugins/new-workspace-items";
import {
  BranchInWorktreeError,
  createNewWorkspaceSetup,
  placementKeyOf,
  refActionOf,
  useNewWorkspaceSetupState,
  type NewWorkspaceSetup,
  type SetupInputs,
  type SetupPlacement,
} from "./new-workspace/setup-model";
import type { IsolationChoice } from "./new-workspace/form";
import { shortenPath } from "@/utils/shorten-path";
import {
  resolveNewWorkspaceAutomaticServerId,
  resolveNewWorkspaceInitialServerId,
} from "./new-workspace-initial-context";
import { useNewWorkspaceDictationTarget } from "./new-workspace/dictation-target";
import { buildNewWorkspaceProjectIconTargets } from "./new-workspace/project-icon-targets";
import {
  type NewWorkspaceProjectChoice,
  useNewWorkspaceProjectPicker,
} from "./new-workspace/project-picker";
import {
  createNewWorkspace,
  type NewWorkspacePlacement,
  type WorkspaceCreationResult,
} from "./new-workspace/create-workspace";
import {
  useExistingWorktrees,
  useProjectWorktrees,
  type ExistingWorktree,
} from "./new-workspace/existing-worktrees";
import { useNewWorkspaceForm } from "./new-workspace/form";
import { ImportSessionButton } from "./new-workspace/import-session-button";
import { useImportSession } from "@/hooks/use-import-session";
import {
  buildTerminalsQueryKey,
  type ListTerminalsPayload,
  upsertCreatedTerminalPayload,
} from "./workspace/terminals/state";
import {
  captureWorkspaceDraftCleanup,
  handOffDraftContext,
  clearCopiedDraftContext,
} from "./new-workspace/background-handoff";
import {
  buildSubmissionSlot,
  runSlotSubmission,
  useIsSlotSubmissionInFlight,
} from "./new-workspace/in-flight-submissions";
import { useNewWorkspaceScreenPresence } from "./new-workspace/screen-presence";

function useIsNewWorkspaceDraftHandoffActive(input: {
  draftId: string | undefined;
  selectedServerId: string;
}): boolean {
  const normalizedDraftId = input.draftId?.trim() ?? "";
  return useCreateFlowStore((state) =>
    isActiveCreateFlowForDraft({
      draftId: normalizedDraftId,
      serverId: input.selectedServerId,
      pending: normalizedDraftId ? state.pendingByDraftId[normalizedDraftId] : null,
    }),
  );
}

function resolveVisibleDraftContextScopeKeys(input: {
  isDraftHandoffActive: boolean;
  draftContextScopeKey: string;
}): readonly string[] {
  if (input.isDraftHandoffActive || !input.draftContextScopeKey) {
    return [];
  }
  return [input.draftContextScopeKey];
}

function isNewWorkspacePending(input: {
  pendingAction: "chat" | "empty" | "terminal" | null;
  isDraftHandoffActive: boolean;
}): boolean {
  return input.pendingAction !== null || input.isDraftHandoffActive;
}

interface NewWorkspaceScreenProps {
  serverId: string;
  sourceDirectory?: string;
  projectId?: string;
  displayName?: string;
  draftId?: string;
  /** Start with no project, when the host supports it. */
  noProject?: boolean;
  /** The launch target to start on, as written by `formatLaunchTarget`. */
  launch?: string;
}

// A terminal launch sends argv, not a message: there is nothing to attach. The composer's draft
// seams are inert because the prompt stays until the launch succeeds.
const NO_TERMINAL_ATTACHMENTS: UserComposerAttachment[] = [];
function noopChangeAttachments() {}
function noopClearDraft() {}
const getTerminalDraftRevision = () => 0;

const PROJECT_PICK_ACTIONS = ["paseo.workspace.project.pick", "paseo.workspace.new"] as const;

interface WorkspaceIsolationState {
  isolation: "local" | "worktree";
  setIsolation: (value: "local" | "worktree") => void;
  /** What the workspace is created as. An existing worktree is a local workspace at its path. */
  effectiveIsolation: "local" | "worktree";
  /** The Isolation field's choice. */
  choice: IsolationChoice;
  /** The worktree an Existing worktree workspace is created in. */
  existingWorktreePath: string | null;
  /** Where the workspace works: the existing worktree, else the project directory. */
  workingDirectory: string | null;
  canCreateWorktree: boolean;
  showRefPicker: boolean;
}

// Preserve the user's worktree choice while route metadata is provisional. Once
// the authoritative placement arrives, unsupported projects fall back to local.
function useWorkspaceIsolation(input: {
  setup: NewWorkspaceSetup;
  supportsMultiplicity: boolean;
  canCreateWorktree: boolean;
  existingWorktrees: readonly ExistingWorktree[];
  projectDirectory: string | null;
}): WorkspaceIsolationState {
  const { setup, supportsMultiplicity, canCreateWorktree, existingWorktrees } = input;
  // The last isolation choice is remembered alongside the other New Workspace
  // form preferences (provider, model, mode). A manual in-screen pick overrides
  // the remembered default until the screen remounts.
  const { preferences } = useFormPreferences();
  const { manualIsolation, existingWorktreePath: chosenPath } = useNewWorkspaceSetupState(setup);
  const isolation = manualIsolation ?? preferences.isolation ?? "local";
  // A worktree that left the list (removed since it was chosen) is no choice.
  const existingWorktreePath =
    canCreateWorktree && existingWorktrees.some((worktree) => worktree.path === chosenPath)
      ? chosenPath
      : null;
  const isWorktree = isolation === "worktree" && canCreateWorktree && !existingWorktreePath;
  const worktreeChoice = isWorktree ? "worktree" : "local";

  return {
    isolation,
    setIsolation: setup.chooseIsolation,
    effectiveIsolation: isWorktree ? "worktree" : "local",
    choice: existingWorktreePath ? "existing" : worktreeChoice,
    existingWorktreePath,
    workingDirectory: existingWorktreePath ?? input.projectDirectory,
    canCreateWorktree,
    showRefPicker: !supportsMultiplicity || isWorktree,
  };
}

/** Create's checkout request, with the model's refusal said in the user's language. */
function checkoutRequestOrExplain(
  resolve: () => PickerCheckoutRequest | undefined,
  t: TFunction,
): PickerCheckoutRequest | undefined {
  try {
    return resolve();
  } catch (error) {
    if (!(error instanceof BranchInWorktreeError)) throw error;
    const branch = error.branchName;
    throw new Error(
      error.worktree.containsCwd
        ? t("newWorkspace.errors.branchInProjectDirectory", { branch })
        : t("newWorkspace.errors.branchInWorktree", {
            branch,
            path: shortenPath(error.worktree.path),
          }),
      { cause: error },
    );
  }
}

function normalizeBranchDetails(
  data: { branchDetails?: BranchPickerDetail[]; branches?: string[] } | undefined,
): BranchPickerDetail[] {
  const details = data?.branchDetails;
  if (details && details.length > 0) return details;
  const names = data?.branches ?? [];
  return names.map((name) => ({ name, committerDate: 0 }));
}

/**
 * "background" means the user left the New workspace screen mid-creation, so nothing navigated
 * and the screen — if still mounted under another route — has to drop its pending state itself.
 */
type SubmitOutcome = "navigated" | "background";

interface SubmitDraftInput {
  clearConsumedDraft: (mode?: "handoff") => void | Promise<void>;
  agentCreation?: {
    result: Promise<AgentSnapshotPayload>;
  };
  serverId: string;
  draftKey: string;
  draftId?: string;
  draftContextScopeKey: string | null;
  initialSetup?: WorkspaceDraftTabSetup;
  workspaceId: string;
  workspaceDirectory: string;
  text: string;
  attachments: ComposerAttachment[];
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
  supportsForgeSearch: boolean;
  resolveClient: () => DaemonClient;
  isStillOnCreateScreen: () => boolean;
}

type NewWorkspaceComposerState = NonNullable<
  ReturnType<typeof useAgentInputDraft>["composerState"]
>;

interface WorkspaceDraftSubmissionConfig {
  cwd: string;
  provider: AgentProvider;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown> | undefined;
  systemPrompt: string | null;
  target: WorkspaceTabTarget;
}

interface WorkspaceRetirementOwner {
  draftId: string;
  admissionRevision: number;
}

async function submitWorkspaceCreation(input: {
  request: CreateWorkspaceRequestOptions;
  client: DaemonClient;
  draftId: string;
  serverId: string;
  launchTarget: LaunchTarget;
  validateNewWorkspace: () => void;
  captureAdmission: (admissionRevision: number) => void;
  claimIdentity: (refreshDestination?: boolean) => Promise<void>;
  onEvent?: (snapshot: CreationSnapshot) => void;
}) {
  const { request, client } = input;
  const admissionRequest = { request, launchTarget: input.launchTarget };
  const retry = await draftCreations.workspaceRetry({
    serverId: input.serverId,
    draftId: input.draftId,
    request: admissionRequest,
    validateNewWorkspace: input.validateNewWorkspace,
    host: input.client,
    onReuse: request.agent ? undefined : input.captureAdmission,
    observe: (kind, key, onEvent) => client.waitForCreation(kind, key, onEvent),
  });
  if (retry.kind === "reuse") {
    const ready = retry.workspace;
    if (!request.agent) return { workspace: ready, error: null };
    if (!request.agent.config) throw new Error("Agent configuration is required");
    const source = request.source;
    let sourceDirectory: string | undefined;
    if (source.kind === "directory") sourceDirectory = source.path;
    if (source.kind === "worktree") sourceDirectory = source.cwd;
    const cwd = remapDraftCwdToWorkspace({
      cwd: request.agent.config.cwd,
      sourceDirectory,
      workspaceDirectory: ready.workspaceDirectory,
    });
    const agentRequest = {
      ...request.agent,
      config: { ...request.agent.config, cwd },
      workspaceId: ready.id,
    };
    const reconciled = await draftCreations.reconcileWorkspace({
      serverId: input.serverId,
      draftId: input.draftId,
      workspaceId: ready.id,
      request: agentRequest,
      observe: (kind, key, onEvent) => client.waitForCreation(kind, key, onEvent),
    });
    const agent =
      reconciled ??
      (await draftCreations.submit({
        serverId: input.serverId,
        draftId: input.draftId,
        kind: "agent",
        onAdmitted: input.claimIdentity,
        request: agentRequest,
        onEvent: (snapshot) => input.onEvent?.({ ...snapshot, workspace: ready }),
        send: (options) => client.createAgent({ ...agentRequest, ...options }),
      }));
    return { workspace: ready, agent, error: null };
  }
  return draftCreations.submit({
    serverId: input.serverId,
    draftId: input.draftId,
    kind: "workspace",
    onAdmitted: async (refreshDestination, admissionRevision) => {
      await input.claimIdentity(refreshDestination);
      input.captureAdmission(admissionRevision);
    },
    request: admissionRequest,
    onEvent: input.onEvent,
    send: (options) => client.createWorkspace({ ...request, ...options }),
  });
}

interface CreateChatAgentInput {
  payload: MessagePayload;
  composerState: ReturnType<typeof useAgentInputDraft>["composerState"];
  forkDraftSetup?: PendingWorkspaceDraftSetup | null;
  ensureWorkspace: (input: {
    cwd: string;
    prompt: string;
    attachments: AgentAttachment[];
    withInitialAgent: boolean;
    agent?: CreateWorkspaceRequestOptions["agent"];
    onEvent?: (snapshot: CreationSnapshot) => void;
    checkpointCorrectedDraft: () => Promise<void>;
  }) => Promise<WorkspaceCreationResult>;
  serverId: string;
  draftKey: string;
  draftId: string;
  clearConsumedDraft: (mode?: "handoff") => void | Promise<void>;
  sourceDraftId?: string;
  draftContextScopeKey: string | null;
  supportsForgeSearch: boolean;
  resolveClient: () => DaemonClient;
  isStillOnCreateScreen: () => boolean;
  labels: {
    composerStateRequired: string;
    selectModel: string;
  };
}

function buildWorkspaceDraftSetupFromComposer(input: {
  cwd: string;
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
}): WorkspaceDraftTabSetup {
  return {
    provider: input.provider,
    cwd: input.cwd,
    modeId: input.composerState.effectiveModeId || null,
    model: input.composerState.effectiveModelId || null,
    thinkingOptionId: input.composerState.effectiveThinkingOptionId || null,
    providerOptions: input.composerState.providerOptions ?? {},
    ...(input.composerState.selectedSystemPrompt
      ? { systemPrompt: input.composerState.selectedSystemPrompt }
      : {}),
  };
}

function buildWorkspaceDraftSetupForCreatedWorkspace(input: {
  forkDraftSetup: PendingWorkspaceDraftSetup | null | undefined;
  workspaceDirectory: string;
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
}): WorkspaceDraftTabSetup {
  return buildWorkspaceDraftSetupFromComposer({
    cwd: input.forkDraftSetup
      ? remapDraftCwdToWorkspace({
          cwd: input.forkDraftSetup.setup.cwd,
          sourceDirectory: input.forkDraftSetup.sourceDirectory,
          workspaceDirectory: input.workspaceDirectory,
        })
      : input.workspaceDirectory,
    provider: input.provider,
    composerState: input.composerState,
  });
}

function buildComposerInitialValues(input: {
  initialSetup?: WorkspaceDraftTabSetup | null;
}): CreateAgentInitialValues | undefined {
  if (input.initialSetup) {
    return {
      provider: input.initialSetup.provider,
      modeId: input.initialSetup.modeId,
      model: input.initialSetup.model,
      thinkingOptionId: input.initialSetup.thinkingOptionId,
      systemPrompt: input.initialSetup.systemPrompt,
    };
  }
  return undefined;
}

function runCreateChatAgent(input: CreateChatAgentInput): Promise<SubmitOutcome> {
  return runSlotSubmission(buildSubmissionSlot(input), () => createWorkspaceChatAgent(input));
}

async function createWorkspaceChatAgent(input: CreateChatAgentInput): Promise<SubmitOutcome> {
  const { payload, composerState, ensureWorkspace, serverId } = input;
  const clearConsumedDraft = input.clearConsumedDraft;
  const { text, attachments } = payload;
  const cwd = input.forkDraftSetup
    ? remapDraftCwdToWorkspace({
        cwd: input.forkDraftSetup.setup.cwd,
        sourceDirectory: input.forkDraftSetup.sourceDirectory,
        workspaceDirectory: payload.cwd,
      })
    : payload.cwd;
  if (!composerState) {
    throw new Error(input.labels.composerStateRequired);
  }
  const provider = composerState.selectedProvider;
  if (!provider) {
    throw new Error(input.labels.selectModel);
  }
  const destinationKey = buildDraftStoreKey({
    serverId,
    agentId: input.draftId,
    draftId: input.draftId,
  });
  const retryRevision = handoffDraftRevision(destinationKey);
  await useWorkspaceAttachmentsStore.hydrate();
  handOffDraftContext({
    draftId: input.draftId,
    sourceScopeKey: input.draftContextScopeKey,
    attachments,
  });
  await useWorkspaceAttachmentsStore.checkpoint();
  const attachmentSubmitFormat = resolveComposerAttachmentSubmitFormat({
    supportsForgeAttachments: input.supportsForgeSearch,
  });
  const { attachments: reviewAttachments } = splitComposerAttachmentsForSubmit(attachments, {
    format: attachmentSubmitFormat,
  });
  const workspaceNamingAttachments = getWorkspaceNamingAttachments(reviewAttachments);
  const wirePayload = splitComposerAttachmentsForSubmit(attachments, {
    format: attachmentSubmitFormat,
  });
  const imagePayload =
    wirePayload.images.length > 0
      ? await prepareImageAttachmentsForSend({
          client: input.resolveClient(),
          images: wirePayload.images,
          reuseUpload: (image, upload) =>
            draftCreations.imageUpload({
              serverId: input.serverId,
              draftId: input.draftId,
              image,
              upload,
            }),
        })
      : {};
  const mergedAttachments = [
    ...(wirePayload.attachments ?? []),
    ...(imagePayload.attachments ?? []),
  ];
  let navigated = false;
  let handoff: Promise<SubmitOutcome> = Promise.resolve("background");
  const initialAgent: NonNullable<CreateWorkspaceRequestOptions["agent"]> = {
    config: {
      provider,
      cwd,
      modeId: composerState.effectiveModeId || undefined,
      model: composerState.effectiveModelId || undefined,
      thinkingOptionId: composerState.effectiveThinkingOptionId || undefined,
      providerOptions: composerState.providerOptions,
      ...(composerState.selectedSystemPrompt
        ? { systemPrompt: composerState.selectedSystemPrompt }
        : {}),
    },
    ...(Object.keys(composerState.metadata).length > 0 ? { metadata: composerState.metadata } : {}),
    initialPrompt: text,
    clientMessageId: `${input.draftId}:initial-message`,
    ...(imagePayload.images ? { images: imagePayload.images } : {}),
    attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
  };
  let handoffWorkspaceId: string | undefined;
  const handOffWorkspace = (workspace: WorkspaceDescriptor) => {
    if (navigated) return;
    navigated = true;
    handoffWorkspaceId = workspace.id;
    if (!input.isStillOnCreateScreen()) return;
    getHostRuntimeStore().acceptWorkspaceSnapshots(serverId, [{ ...workspace, status: "running" }]);
    const initialSetup = buildWorkspaceDraftSetupForCreatedWorkspace({
      forkDraftSetup: input.forkDraftSetup,
      workspaceDirectory: workspace.workspaceDirectory,
      provider,
      composerState,
    });
    handoff = submitWorkspaceDraft({
      clearConsumedDraft,
      draftKey: input.draftKey,
      draftContextScopeKey: input.draftContextScopeKey,
      resolveClient: input.resolveClient,
      isStillOnCreateScreen: input.isStillOnCreateScreen,
      serverId,
      draftId: input.draftId,
      initialSetup,
      workspaceId: workspace.id,
      workspaceDirectory: workspace.workspaceDirectory,
      text,
      attachments,
      provider,
      composerState,
      supportsForgeSearch: input.supportsForgeSearch,
      agentCreation,
    });
    // Readiness can precede the final receipt. The caller awaits this task on both outcomes.
    void handoff.catch(() => undefined);
  };
  const execute = async (): Promise<AgentSnapshotPayload> => {
    const { workspace, agent } = await ensureWorkspace({
      cwd,
      prompt: text,
      attachments: workspaceNamingAttachments,
      withInitialAgent: true,
      agent: initialAgent,
      checkpointCorrectedDraft: async () => {
        const saved = await checkpointHandedOffDraft({
          serverId,
          draftId: input.draftId,
          draftKey: destinationKey,
          retryRevision,
          draft: { text, attachments: userAttachmentsOnly(attachments) },
          metadata: composerState.metadata,
        });
        if (!saved) throw new Error("The workspace draft changed. Review it before retrying.");
      },
      onEvent: (snapshot) => {
        if (snapshot.workspace) handOffWorkspace(normalizeWorkspaceDescriptor(snapshot.workspace));
      },
    });
    if (!agent) throw new Error("Workspace creation returned no agent");
    // Legacy agent creation has no lifecycle events. Its result still proves readiness.
    handOffWorkspace(workspace);
    return agent;
  };
  // A retry after a failed agent start belongs to the ready workspace's draft, not to this creation.
  const agentCreation = { result: Promise.resolve().then(() => execute()) };
  let agent: AgentSnapshotPayload;
  try {
    agent = await agentCreation.result;
  } catch (error) {
    // Once handed off to the workspace draft tab, that tab owns surfacing agent startup errors.
    if ((await handoff) === "navigated") return "navigated";
    throw error;
  }
  let handoffFailed = false;
  const outcome = await handoff.catch((error) => {
    handoffFailed = true;
    console.warn("[NewWorkspace] Could not hand off the completed creation", error);
    if (!handoffWorkspaceId || !input.isStillOnCreateScreen()) return "background" as const;
    navigateToWorkspace({
      serverId,
      workspaceId: handoffWorkspaceId,
      target: { kind: "agent", agentId: agent.id },
    });
    return "navigated" as const;
  });
  const cleanUp = async () => {
    await clearConsumedDraft();
    if (outcome === "background" || handoffFailed) {
      clearCopiedDraftContext({
        draftId: input.draftId,
        sourceScopeKey: input.draftContextScopeKey,
      });
    }
    await useWorkspaceAttachmentsStore.checkpoint();
    await workspaceDraftSetups.checkpoint();
    await flushDraftPersistStorage();
  };
  try {
    await cleanUp();
  } catch (error) {
    console.warn("[NewWorkspace] Could not clean up the completed creation", error);
    void cleanUp().catch((retryError) =>
      console.warn("[NewWorkspace] Cleanup retry failed", retryError),
    );
  }
  return outcome;
}

function buildComposerConfig(input: {
  serverId: string;
  workspaceDirectory: string | null;
  sourceDirectory: string | null;
  initialSetup?: WorkspaceDraftTabSetup | null;
}): Parameters<typeof useAgentInputDraft>[0]["composer"] {
  const { serverId, workspaceDirectory, sourceDirectory, initialSetup } = input;
  const workingDir = workspaceDirectory || sourceDirectory || undefined;
  return {
    initialServerId: serverId || null,
    initialValues: buildComposerInitialValues({ initialSetup }),
    initialProviderOptions: initialSetup?.providerOptions,
    context: "new-workspace" as const,
    isVisible: true,
    lockedWorkingDir: workingDir,
  };
}

function usePendingWorkspaceDraftSetup(
  draftId: string | undefined,
): PendingWorkspaceDraftSetup | null {
  const normalizedDraftId = draftId?.trim() ?? "";
  return useWorkspaceDraftSubmissionStore((state) => {
    if (!normalizedDraftId) {
      return null;
    }
    return state.setupByDraftId[normalizedDraftId] ?? null;
  });
}

function resolveWorkspaceDraftSubmissionConfig(input: {
  draftId: string;
  workspaceDirectory: string;
  provider: AgentProvider;
  composerState: NewWorkspaceComposerState;
  initialSetup?: WorkspaceDraftTabSetup;
}): WorkspaceDraftSubmissionConfig {
  const { draftId, workspaceDirectory, provider, composerState, initialSetup } = input;
  if (initialSetup) {
    return {
      cwd: initialSetup.cwd,
      provider: initialSetup.provider,
      modeId: initialSetup.modeId,
      model: initialSetup.model,
      thinkingOptionId: initialSetup.thinkingOptionId,
      providerOptions: initialSetup.providerOptions,
      systemPrompt: initialSetup.systemPrompt ?? null,
      target: { kind: "draft", draftId, setup: initialSetup },
    };
  }
  return {
    cwd: workspaceDirectory,
    provider,
    modeId: composerState.effectiveModeId || null,
    model: composerState.effectiveModelId || null,
    thinkingOptionId: composerState.effectiveThinkingOptionId || null,
    providerOptions: composerState.providerOptions,
    systemPrompt: composerState.selectedSystemPrompt || null,
    target: { kind: "draft", draftId },
  };
}

async function submitWorkspaceDraft(input: SubmitDraftInput): Promise<SubmitOutcome> {
  const {
    serverId,
    draftId: draftIdInput,
    workspaceId,
    workspaceDirectory,
    text,
    attachments,
    provider,
    composerState,
    initialSetup,
  } = input;
  const draftId = draftIdInput?.trim() || generateDraftId();
  const clientMessageId = `${draftId}:initial-message`;
  const timestamp = Date.now();
  const wirePayload = splitComposerAttachmentsForSubmit(attachments, {
    format: resolveComposerAttachmentSubmitFormat({
      supportsForgeAttachments: input.supportsForgeSearch,
    }),
  });
  const submission = resolveWorkspaceDraftSubmissionConfig({
    draftId,
    workspaceDirectory,
    provider,
    composerState,
    initialSetup,
  });
  const saved = await checkpointHandedOffDraft({
    serverId,
    draftId,
    draftKey: buildDraftStoreKey({ serverId, agentId: draftId, draftId }),
    draft: { text, attachments: userAttachmentsOnly(attachments) },
    metadata: composerState.metadata,
  });
  if (!saved || !input.isStillOnCreateScreen()) return "background";
  const started = useCreateFlowStore.getState().trySetPending({
    serverId,
    draftId,
    workspaceId,
    agentId: null,
    clientMessageId,
    text: text.trim(),
    timestamp,
    ...(wirePayload.images.length > 0 ? { images: wirePayload.images } : {}),
    ...(wirePayload.attachments.length > 0 ? { attachments: wirePayload.attachments } : {}),
  });
  if (!started) return "navigated";
  useWorkspaceDraftSubmissionStore.getState().setPending({
    serverId,
    workspaceId,
    draftId,
    text: text.trim(),
    attachments,
    cwd: submission.cwd,
    provider: submission.provider,
    clientMessageId,
    timestamp,
    ...(submission.modeId ? { modeId: submission.modeId } : {}),
    ...(submission.model ? { model: submission.model } : {}),
    ...(submission.thinkingOptionId ? { thinkingOptionId: submission.thinkingOptionId } : {}),
    ...(submission.providerOptions ? { providerOptions: submission.providerOptions } : {}),
    ...(submission.systemPrompt ? { systemPrompt: submission.systemPrompt } : {}),
    allowEmptyText: true,
    agentCreation: input.agentCreation,
  });
  // The destination already owns the submission. Preserve the source draft if storage fails.
  void Promise.resolve(input.clearConsumedDraft("handoff")).catch((error) => {
    console.warn("[NewWorkspace] Could not clear the handed-off draft", error);
  });
  navigateToWorkspace({
    serverId,
    workspaceId,
    target: submission.target,
  });
  return "navigated";
}

function useNewWorkspaceHostSelector(input: {
  initialServerId: string;
  allServerIds: string[];
  projects: HostProjectListItem[];
  lastActiveProject: HostProjectListItem | null;
  hostConnectionStatusByServerId: ReadonlyMap<string, HostRuntimeConnectionStatus>;
  workspaceMultiplicityByServerId: ReadonlyMap<string, boolean>;
}) {
  const routeServerId = input.initialServerId.trim();
  const defaultServerId = useMemo(
    () =>
      resolveNewWorkspaceInitialServerId({
        allServerIds: input.allServerIds,
        routeServerId: input.initialServerId,
        lastActiveProject: input.lastActiveProject,
        projects: input.projects,
        hostConnectionStatusByServerId: input.hostConnectionStatusByServerId,
        workspaceMultiplicityByServerId: input.workspaceMultiplicityByServerId,
      }),
    [
      input.allServerIds,
      input.hostConnectionStatusByServerId,
      input.initialServerId,
      input.lastActiveProject,
      input.projects,
      input.workspaceMultiplicityByServerId,
    ],
  );
  const [automaticSelection, setAutomaticSelection] = useState(() => ({
    routeServerId,
    serverId: defaultServerId,
  }));
  const [manualSelection, setManualSelection] = useState<{
    routeServerId: string;
    serverId: string;
  } | null>(null);
  const [hostPickerOpen, setHostPickerOpen] = useState(false);

  useEffect(() => {
    setAutomaticSelection((current) => {
      const nextServerId =
        current.routeServerId === routeServerId
          ? resolveNewWorkspaceAutomaticServerId({
              allServerIds: input.allServerIds,
              routeServerId: input.initialServerId,
              lastActiveProject: input.lastActiveProject,
              projects: input.projects,
              hostConnectionStatusByServerId: input.hostConnectionStatusByServerId,
              workspaceMultiplicityByServerId: input.workspaceMultiplicityByServerId,
              currentServerId: current.serverId,
              nextServerId: defaultServerId,
            })
          : defaultServerId;

      if (current.routeServerId === routeServerId && current.serverId === nextServerId) {
        return current;
      }

      return { routeServerId, serverId: nextServerId };
    });
  }, [
    defaultServerId,
    input.allServerIds,
    input.hostConnectionStatusByServerId,
    input.initialServerId,
    input.lastActiveProject,
    input.projects,
    input.workspaceMultiplicityByServerId,
    routeServerId,
  ]);

  const automaticServerId =
    automaticSelection.routeServerId === routeServerId &&
    input.allServerIds.includes(automaticSelection.serverId)
      ? automaticSelection.serverId
      : defaultServerId;
  const selectedServerId =
    manualSelection?.routeServerId === routeServerId &&
    input.allServerIds.includes(manualSelection.serverId)
      ? manualSelection.serverId
      : automaticServerId;

  const handleSelectHost = useCallback(
    (id: string) => {
      setManualSelection({ routeServerId, serverId: id });
      setHostPickerOpen(false);
    },
    [routeServerId],
  );

  const handleHostPickerOpenChange = useCallback((open: boolean) => {
    setHostPickerOpen(open);
  }, []);

  const openHostPicker = useCallback(() => {
    setHostPickerOpen(true);
  }, []);

  return {
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
  };
}

interface NewWorkspaceInitialContextState {
  allHosts: HostProfile[];
  selectedServerId: string;
  hostPickerOpen: boolean;
  handleSelectHost: (id: string) => void;
  handleHostPickerOpenChange: (open: boolean) => void;
  openHostPicker: () => void;
  projects: HostProjectListItem[];
  routeProject: HostProjectListItem | null;
  routeProjectContextViewKey: string | null;
  lastActiveProject: HostProjectListItem | null;
}

function useNewWorkspaceInitialContext({
  serverId,
  sourceDirectory: sourceDirectoryProp,
  projectId,
  displayName: displayNameProp,
}: NewWorkspaceScreenProps): NewWorkspaceInitialContextState {
  const allHosts = useHosts();
  const allServerIds = useMemo(() => allHosts.map((h) => h.serverId), [allHosts]);
  const projects = useHostProjects(allServerIds);
  const routeDisplayName = displayNameProp?.trim() ?? "";
  const routePlacement = useMemo(
    () =>
      hostProjectFromRoute({
        serverId,
        projectId,
        displayName: routeDisplayName,
        sourceDirectory: sourceDirectoryProp,
      }),
    [projectId, routeDisplayName, serverId, sourceDirectoryProp],
  );
  const routeProject = useMemo(() => {
    if (!routePlacement) return null;
    return (
      resolveHostProjectCandidate({
        candidate: routePlacement,
        projects,
        serverId,
      }) ?? routePlacement
    );
  }, [projects, routePlacement, serverId]);
  const lastWorkspaceSelection = useLastWorkspaceSelection();
  const lastWorkspaceServerId = useMemo(
    () =>
      lastWorkspaceSelection && allServerIds.includes(lastWorkspaceSelection.serverId)
        ? lastWorkspaceSelection.serverId
        : null,
    [allServerIds, lastWorkspaceSelection],
  );
  const lastWorkspaceId = lastWorkspaceServerId ? lastWorkspaceSelection!.workspaceId : null;
  const lastWorkspace = useWorkspace(lastWorkspaceServerId, lastWorkspaceId);
  const lastActiveProject = useMemo(
    () =>
      lastWorkspaceServerId
        ? hostProjectFromWorkspace({ serverId: lastWorkspaceServerId, workspace: lastWorkspace })
        : null,
    [lastWorkspace, lastWorkspaceServerId],
  );
  const hostConnectionStatusByServerId = useHostRuntimeConnectionStatuses(allServerIds);
  const workspaceMultiplicityByServerId = useHostFeatureMap(allServerIds, "workspaceMultiplicity");
  const {
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
  } = useNewWorkspaceHostSelector({
    initialServerId: serverId,
    allServerIds,
    projects,
    lastActiveProject,
    hostConnectionStatusByServerId,
    workspaceMultiplicityByServerId,
  });

  return {
    allHosts,
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
    projects,
    routeProject,
    routeProjectContextViewKey: routePlacement?.viewKey ?? null,
    lastActiveProject,
  };
}

export function NewWorkspaceScreen(props: NewWorkspaceScreenProps) {
  const { t } = useTranslation();
  const [ready, setReady] = useState(
    () => workspaceDraftSetups.hasHydrated() && useDraftStore.persist.hasHydrated(),
  );
  const [error, setError] = useState<Error | null>(null);
  const [revision, retry] = useState(0);
  const retryHydration = useCallback(() => retry((value) => value + 1), []);
  const failedDraft = useMemo(
    () => ({ hydrationError: error, retryHydration }),
    [error, retryHydration],
  );
  useEffect(() => {
    let cancelled = false;
    setError(null);
    const hydrate = async () => {
      await workspaceDraftSetups.hydrate();
      if (!useDraftStore.persist.hasHydrated()) await useDraftStore.persist.rehydrate();
      // Zustand reports read failures through its callback rather than rejecting rehydrate().
      if (!useDraftStore.persist.hasHydrated()) throw new Error("Saved draft hydration failed");
    };
    void hydrate().then(
      () => {
        if (!cancelled) setReady(true);
        return undefined;
      },
      (failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure : new Error(String(failure)));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [revision]);
  if (!ready)
    return (
      <View style={styles.container}>
        {error ? <DraftHydrationError draft={failedDraft} /> : <Text>{t("common.loading")}</Text>}
      </View>
    );
  return <NewWorkspaceScreenReady key={props.draftId ?? "new-workspace"} {...props} />;
}

function useWorkspaceLaunchTarget(selectedServerId: string, launch?: string, draftId?: string) {
  // Launch target: what the composer submits to (chat agent, or a terminal
  // profile). Mirrors useWorkspaceIsolation's pattern below: the derived
  // value reads live from preferences until the user manually picks
  // something in this screen, so the async preferences load doesn't race a
  // frozen useState initializer.
  const { preferences: formPreferences, updatePreferences: updateFormPreferences } =
    useFormPreferences();
  const { config: daemonConfig } = useDaemonConfig(selectedServerId);
  const terminalProfiles: readonly TerminalProfile[] = useMemo(
    () => resolveTerminalProfiles(daemonConfig?.terminalProfiles),
    [daemonConfig?.terminalProfiles],
  );
  // Manual selection wins once the user picks something; until then the target
  // reads live from preferences so the async load can't race a frozen
  // initializer. Both go through `resolveLaunchTarget`, so a profile deleted
  // daemon-side falls back to chat rather than leaving a dead selection.
  const [manualLaunchTarget, setManualLaunchTarget] = useState<LaunchTarget | null>(() =>
    parseLaunchTarget(launch),
  );
  const launchTarget = useMemo(
    () => resolveLaunchTarget(manualLaunchTarget ?? formPreferences.launchTarget, terminalProfiles),
    [manualLaunchTarget, formPreferences.launchTarget, terminalProfiles],
  );
  const terminalDraft = useAgentInputDraft({
    draftKey: buildNewWorkspaceTerminalDraftKey(draftId),
  });
  const {
    isTerminalLaunch,
    selectedTerminalProfile,
    terminalTakesPrompt,
    terminalCommand,
    terminalPlaceholder,
    terminalSubmitLabel,
    launchFocusKey,
  } = useTerminalComposerState({ launchTarget, terminalProfiles });
  const terminalText = useTerminalComposerText({
    draft: terminalDraft,
    command: terminalCommand,
    launchFocusKey,
  });

  return {
    updateFormPreferences,
    terminalProfiles,
    setManualLaunchTarget,
    launchTarget,
    terminalDraft,
    isTerminalLaunch,
    selectedTerminalProfile,
    terminalTakesPrompt,
    terminalPlaceholder,
    terminalSubmitLabel,
    launchFocusKey,
    terminalText,
  };
}

function NewWorkspaceScreenReady({
  serverId,
  sourceDirectory: sourceDirectoryProp,
  projectId,
  displayName: displayNameProp,
  draftId,
  noProject: routeNoProject = false,
  launch,
}: NewWorkspaceScreenProps) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const toast = useToast();
  const composerEditing = useNewWorkspaceComposerEditing();
  const { leaveFullscreen } = composerEditing;
  const mergeWorkspaces = useCallback(
    (targetServerId: string, workspaces: Iterable<WorkspaceDescriptor>) => {
      getHostRuntimeStore().acceptWorkspaceSnapshots(targetServerId, Array.from(workspaces));
    },
    [],
  );
  const {
    allHosts,
    selectedServerId,
    hostPickerOpen,
    handleSelectHost,
    handleHostPickerOpenChange,
    openHostPicker,
    projects,
    routeProject,
    routeProjectContextViewKey,
    lastActiveProject,
  } = useNewWorkspaceInitialContext({
    serverId,
    sourceDirectory: sourceDirectoryProp,
    projectId,
    displayName: displayNameProp,
  });
  // COMPAT(workspaceMultiplicity): added in v0.1.97, drop the gate when floor >= v0.1.97
  const supportsWorkspaceMultiplicity = useHostFeature(selectedServerId, "workspaceMultiplicity");
  const supportsForgeSearch = useHostFeature(selectedServerId, "forgeSearch");
  // COMPAT(projectlessWorkspaces): added in v0.22.0, remove gate after 2027-06-10.
  const supportsNoProject = useHostFeature(selectedServerId, "projectlessWorkspaces");
  const hostProjectsLoaded = useSessionStore(
    (state) => state.sessions[selectedServerId]?.hasHydratedWorkspaces ?? false,
  );
  const [creationIdentity, setCreationIdentity] = useState(() => ({
    worktreeSlug: createNameId(),
  }));
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const composerError = useMemo(
    () => (errorMessage ? { message: errorMessage, dismiss: () => setErrorMessage(null) } : null),
    [errorMessage],
  );
  const [creationResult, setCreationResult] = useState<
    (WorkspaceCreationResult & { retirementOwner?: WorkspaceRetirementOwner }) | { workspace: null }
  >({ workspace: null });
  const [pendingAction, setPendingAction] = useState<"chat" | "empty" | "terminal" | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const openAddProjectPicker = useOpenAddProject();
  const [isolationPickerOpen, setIsolationPickerOpen] = useState(false);
  const [pickerSearchQuery, setPickerSearchQuery] = useState("");
  const [debouncedPickerSearchQuery, setDebouncedPickerSearchQuery] = useState("");
  const pickerAnchorRef = useRef<View>(null);
  const projectPickerAnchorRef = useRef<View>(null);
  const isolationPickerAnchorRef = useRef<View>(null);
  const hostPickerAnchorRef = useRef<View | null>(null);
  const isDraftHandoffActive = useIsNewWorkspaceDraftHandoffActive({ draftId, selectedServerId });
  const draftKey = buildNewWorkspaceDraftKey(draftId, {
    serverId,
    projectId,
    sourceDirectory: sourceDirectoryProp,
  });
  const isSubmissionInFlight = useIsSlotSubmissionInFlight(
    buildSubmissionSlot({
      serverId: selectedServerId,
      draftKey,
    }),
  );
  const isStillOnCreateScreen = useNewWorkspaceScreenPresence();
  const isScreenFocused = useIsFocused();

  const {
    updateFormPreferences,
    terminalProfiles,
    setManualLaunchTarget,
    launchTarget,
    terminalDraft,
    isTerminalLaunch,
    selectedTerminalProfile,
    terminalTakesPrompt,
    terminalPlaceholder,
    terminalSubmitLabel,
    launchFocusKey,
    terminalText,
  } = useWorkspaceLaunchTarget(selectedServerId, launch, draftId);

  useEffect(() => {
    const trimmed = pickerSearchQuery.trim();
    if (!trimmed) {
      setDebouncedPickerSearchQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedPickerSearchQuery(trimmed), 180);
    return () => clearTimeout(timer);
  }, [pickerSearchQuery]);

  const { workspace } = creationResult;
  const client = useHostRuntimeClient(selectedServerId);
  const isConnected = useHostRuntimeIsConnected(selectedServerId);
  const restoredPlacement = useMemo(() => {
    const identity = { serverId: selectedServerId, draftKey };
    const saved = useWorkspaceDraftSubmissionStore.getState().getPlacement(identity);
    const currentId = useDraftStore.getState().getDraftCreationId(identity);
    if (!saved || saved.creationId !== currentId || saved.target.serverId !== selectedServerId)
      return null;
    if (!saved.target.projectId || !saved.sourceDirectory) return saved;
    const hosts = projects
      .flatMap((project) => project.hosts)
      .filter((host) => host.serverId === selectedServerId);
    if (hosts.some((host) => host.projectId === saved.target.projectId)) return saved;
    const matches = hosts.filter((host) => host.iconWorkingDir === saved.sourceDirectory);
    const replacementId = matches.length === 1 ? matches[0]?.projectId : null;
    return replacementId
      ? { ...saved, target: { ...saved.target, projectId: replacementId } }
      : saved;
  }, [draftKey, selectedServerId, projects]);
  const {
    choice: projectChoice,
    selectedProject,
    selectedSourceDirectory,
    projectPickerOptions,
    projectByOptionId,
    selectedProjectOptionId,
    handleSelectProjectOption: selectProjectOption,
  } = useNewWorkspaceProjectPicker({
    selectedServerId,
    projects,
    routeProject,
    routeProjectContextViewKey,
    lastActiveProject,
    allowAllProjects: supportsWorkspaceMultiplicity,
    restoredProjectId: restoredPlacement?.target.projectId,
    noProject: {
      supported: supportsNoProject,
      requested: routeNoProject,
      projectsLoaded: hostProjectsLoaded,
      label: t("newWorkspace.fields.noProject"),
    },
  });
  const projectIconTargets = useMemo(
    () => buildNewWorkspaceProjectIconTargets(projects, selectedServerId),
    [projects, selectedServerId],
  );

  const projectIconDataByProjectViewKey = useProjectIcons({
    projects: projectIconTargets,
  });
  const forkDraftSetup = usePendingWorkspaceDraftSetup(draftId);
  const draftContextScopeKey = useDraftWorkspaceAttachmentScopeKey(draftId);
  const visibleDraftContextScopeKeys = useMemo(
    () => resolveVisibleDraftContextScopeKeys({ isDraftHandoffActive, draftContextScopeKey }),
    [draftContextScopeKey, isDraftHandoffActive],
  );
  const chatDraft = useAgentInputDraft({
    draftKey,
    composer: buildComposerConfig({
      serverId: selectedServerId,
      workspaceDirectory: workspace?.workspaceDirectory ?? null,
      sourceDirectory: selectedSourceDirectory,
      initialSetup: forkDraftSetup?.setup ?? restoredPlacement?.composerSetup,
    }),
  });
  const composerState = chatDraft.composerState;
  const clearChatDraft = chatDraft.clear;
  const supportsWorktreeList = useHostFeature(selectedServerId, "checkoutWorktreeList");
  const projectWorktrees = useProjectWorktrees({
    serverId: selectedServerId,
    cwd: selectedSourceDirectory,
    enabled: supportsWorktreeList,
  });
  const { setup, pluginProject, canCreateWorktree, isPending } = usePluginSetup({
    draftKey,
    serverId: selectedServerId,
    project: selectedProject,
    choice: projectChoice.kind,
    worktrees: projectWorktrees,
    supportsMultiplicity: supportsWorkspaceMultiplicity,
    pendingAction,
    isDraftHandoffActive,
    updatePreferences: updateFormPreferences,
    setAttachments: chatDraft.setAttachments,
  });
  const dispatchPickerSelection = setup.dispatchPicker;
  const setupState = useNewWorkspaceSetupState(setup);
  const selectedItem = setupState.pickerSelection.selectedItem;
  const supportsRefActions = useHostFeature(selectedServerId, "worktreeRefActions");
  const { refActions } = setupState;
  const refActionFor = useMemo(
    () => ({
      branch: refActionOf({ refActions, supportsRefActions, kind: "branch" }),
      "github-pr": refActionOf({ refActions, supportsRefActions, kind: "github-pr" }),
    }),
    [refActions, supportsRefActions],
  );
  const existingWorktrees = useExistingWorktrees(projectWorktrees);

  const handleForgeChangeRequestDetected = useCallback(() => {
    dispatchPickerSelection({ type: "pr-detected" });
  }, [dispatchPickerSelection]);

  const handleForgeChangeRequestAutoAttach = useCallback(
    (item: ForgeSearchItem) => {
      dispatchPickerSelection({
        type: "pr-added",
        item: { kind: "github-pr", item },
      });
    },
    [dispatchPickerSelection],
  );

  const withConnectedClient = useCallback(() => {
    const connectedClient = getHostRuntimeStore().getClient(selectedServerId);
    if (!connectedClient?.isConnected) {
      throw new Error(t("newWorkspace.errors.hostDisconnected"));
    }
    return connectedClient;
  }, [selectedServerId, t]);

  const clientReady = isConnected && Boolean(client);

  const { status: checkoutStatus } = useCheckoutStatusQuery({
    serverId: selectedServerId,
    cwd: selectedSourceDirectory ?? "",
  });

  const {
    effectiveIsolation,
    setIsolation,
    showRefPicker,
    choice,
    existingWorktreePath,
    workingDirectory,
  } = useWorkspaceIsolation({
    setup,
    supportsMultiplicity: supportsWorkspaceMultiplicity,
    canCreateWorktree,
    existingWorktrees,
    projectDirectory: selectedSourceDirectory,
  });

  const {
    branchDetails,
    prItems,
    changeRequestContext,
    isBranchesLoading,
    isBranchesFetching,
    isPrsFetching,
  } = useRefPickerQueries({
    client,
    clientReady,
    serverId: selectedServerId,
    sourceDirectory: selectedSourceDirectory,
    pickerOpen,
    showRefPicker,
    isScreenFocused,
    debouncedSearchQuery: debouncedPickerSearchQuery,
    supportsForgeSearch,
    selectedItem,
  });

  const workspaceStart = forkDraftSetup ? "fork" : "fresh";
  const baseItem = useMemo(
    () =>
      selectedItem ??
      (checkoutStatus ? defaultBasePickerItem(checkoutStatus, workspaceStart) : null),
    [checkoutStatus, selectedItem, workspaceStart],
  );
  const dictationTarget = useNewWorkspaceDictationTarget({
    draftKeys: { chat: draftKey, terminal: buildNewWorkspaceTerminalDraftKey(draftId) },
    launchTarget,
    selectLaunchTarget: setManualLaunchTarget,
    currentRoute: {
      serverId,
      sourceDirectory: sourceDirectoryProp,
      projectId,
      displayName: displayNameProp,
      draftId,
      noProject: routeNoProject,
      launch,
    },
    selection: {
      serverId: selectedServerId,
      sourceDirectory: selectedSourceDirectory ?? undefined,
      projectId:
        (selectedProject && getHostProjectId(selectedProject, selectedServerId)) ?? undefined,
      displayName: selectedProject?.projectName,
      noProject: projectChoice.kind === "no-project",
    },
    placementKey: placementKeyOf(setupState, {
      createsWorktree: showRefPicker,
      workingDirectory,
      baseItem,
      supportsRefActions,
    }),
  });
  const { options, itemById, selectedOptionId }: PickerOptionData = useMemo(
    () =>
      buildPickerOptionData({
        branchDetails,
        prItems,
        baseItem,
      }),
    [baseItem, branchDetails, prItems],
  );
  const triggerLabel = useMemo(() => {
    const displayItem = itemById.get(selectedOptionId);
    return displayItem ? pickerItemLabel(displayItem) : "main";
  }, [itemById, selectedOptionId]);
  const selectPickerItem = useCallback(
    (item: PickerItem) => {
      setup.chooseRef(item);
      setPickerOpen(false);
    },
    [setup],
  );

  const pluginScreen = useMemo<NewWorkspaceItemsScreen>(
    () => ({ project: pluginProject, isolation: effectiveIsolation, baseItem, locked: isPending }),
    [baseItem, effectiveIsolation, isPending, pluginProject],
  );

  const handleSelectOption = useCallback(
    (id: string) => {
      const item = itemById.get(id);
      if (!item) return;
      selectPickerItem(item);
    },
    [itemById, selectPickerItem],
  );

  const clearPickerSelectionForTargetChange = useCallback(
    (currentTargetId: string, nextTargetId: string) => {
      const nextAttachments = clearPickerPrAttachmentForTargetChange({
        attachments: chatDraft.attachments,
        currentTargetId,
        nextTargetId,
      });
      if (nextAttachments === chatDraft.attachments) return;
      chatDraft.setAttachments(nextAttachments);
      dispatchPickerSelection({ type: "target-changed" });
    },
    [chatDraft, dispatchPickerSelection],
  );

  const handleSelectProjectOption = useCallback(
    (id: string) => {
      // selectProjectOption enforces selectability (worktree-only when
      // multiplicity is off, any project when it's on); don't re-gate here on
      // canCreateWorktree or non-git projects become unselectable.
      selectProjectOption(id);
      setProjectPickerOpen(false);
      clearPickerSelectionForTargetChange(selectedProjectOptionId, id);
    },
    [clearPickerSelectionForTargetChange, selectProjectOption, selectedProjectOptionId],
  );

  const handleSelectWorkspaceHost = useCallback(
    (id: string) => {
      handleSelectHost(id);
      clearPickerSelectionForTargetChange(selectedServerId, id);
    },
    [clearPickerSelectionForTargetChange, handleSelectHost, selectedServerId],
  );

  const handleAddProject = useCallback(() => {
    setProjectPickerOpen(false);
    openAddProjectPicker(selectedServerId);
  }, [openAddProjectPicker, selectedServerId]);

  const handleAddHost = useAddHost();

  const openPicker = useCallback(() => {
    setPickerOpen(true);
  }, []);

  const openProjectPicker = useCallback(() => {
    setProjectPickerOpen(true);
  }, []);

  // On this screen, both project-pick and new-workspace open the chooser. The
  // screen's scope takes them ahead of global new-workspace navigation, which
  // would drop the draft.
  const actionScope = useActionScope("paseo.new-workspace", { active: isScreenFocused });
  useActionHandler(PROJECT_PICK_ACTIONS, openProjectPicker, {
    scope: actionScope,
    enabled: isStillOnCreateScreen,
  });

  const openIsolationPicker = useCallback(() => {
    setIsolationPickerOpen(true);
  }, []);

  const handleIsolationPickerOpenChange = useCallback((nextOpen: boolean) => {
    setIsolationPickerOpen(nextOpen);
  }, []);

  const handleClearDraft = useCallback(() => {
    // No-op: screen navigates away on success, text should stay for retry on error
  }, []);

  const handlePickerOpenChange = useCallback((nextOpen: boolean) => {
    setPickerOpen(nextOpen);
    if (!nextOpen) {
      setPickerSearchQuery("");
    }
  }, []);

  const handleProjectPickerOpenChange = useCallback((nextOpen: boolean) => {
    setProjectPickerOpen(nextOpen);
  }, []);

  const ensureWorkspace = useCallback(
    async (
      input: {
        cwd: string;
        prompt: string;
        attachments: AgentAttachment[];
        withInitialAgent: boolean;
        agent?: CreateWorkspaceRequestOptions["agent"];
        onEvent?: (snapshot: CreationSnapshot) => void;
        checkpointCorrectedDraft?: () => Promise<void>;
      },
      preparedId?: string,
      composerSetup?: WorkspaceDraftTabSetup,
    ) => {
      if (creationResult.workspace) {
        return creationResult;
      }
      const connectedClient = withConnectedClient();
      const creationDraftId =
        preparedId ??
        (await prepareDraftCreation({
          serverId: selectedServerId,
          draftKey,
          proposedId: draftId ?? generateDraftId(),
        }));
      const createsWorktree =
        projectChoice.kind === "project" &&
        (!supportsWorkspaceMultiplicity || effectiveIsolation === "worktree");
      let placement: NewWorkspacePlacement;
      let validateNewWorkspace = () => {};
      const admittedSetup = setup.getSnapshot();
      let admittedBase = admittedSetup.pickerSelection.selectedItem;
      if (projectChoice.kind === "project") {
        if (!selectedSourceDirectory || !workingDirectory)
          throw new Error("Choose a host for this project");
        const checkoutStatusForCreate = createsWorktree
          ? await ensureCheckoutStatus({
              queryClient,
              client: connectedClient,
              serverId: selectedServerId,
              cwd: selectedSourceDirectory,
            })
          : null;
        if (checkoutStatusForCreate) {
          const base =
            selectedItem ?? defaultBasePickerItem(checkoutStatusForCreate, workspaceStart);
          admittedBase = base;
          validateNewWorkspace = () =>
            checkoutRequestOrExplain(() => setup.checkoutRequestFor(base), t);
        }
        placement = {
          kind: "project",
          project: projectChoice.project,
          isolation: createsWorktree ? "worktree" : "local",
          sourceDirectory: workingDirectory,
          worktreeSlug: createsWorktree
            ? await draftCreations.worktreeSlug({
                serverId: selectedServerId,
                draftId: creationDraftId,
                proposed: creationIdentity.worktreeSlug,
              })
            : creationIdentity.worktreeSlug,
          checkoutRequest:
            checkoutStatusForCreate && admittedBase
              ? pickerItemToCheckoutRequest(admittedBase, setup.refActionFor(admittedBase.kind))
              : undefined,
          branchName: admittedSetup.branch,
        };
      } else {
        placement = { kind: projectChoice.kind };
      }
      let retirementOwner: WorkspaceRetirementOwner | undefined;
      const normalizedWorkspace = await createNewWorkspace({
        placement,
        idempotencyKey: creationDraftId,
        launchTarget,
        metadata: admittedSetup.metadata,
        withInitialAgent: input.withInitialAgent,
        prompt: input.prompt,
        attachments: input.attachments,
        agent: input.agent,
        onEvent: input.onEvent,
        mergeWorkspaces,
        serverId: selectedServerId,
        resolveClient: () => connectedClient,
        messages: {
          createFailed: t("newWorkspace.errors.createWorktreeFailed"),
          hostCannotCreateWithNoProject: t("newWorkspace.errors.noProjectUnsupported"),
          chooseProject: "Choose a project",
        },
        dispatch: (request) =>
          submitWorkspaceCreation({
            request,
            client: connectedClient,
            draftId: creationDraftId,
            serverId: selectedServerId,
            launchTarget,
            validateNewWorkspace,
            onEvent: input.onEvent,
            captureAdmission: (admissionRevision) => {
              retirementOwner = { draftId: creationDraftId, admissionRevision };
            },
            claimIdentity: async (refreshDestination) => {
              await claimDraftCreation({
                serverId: selectedServerId,
                draftKey,
                expectedId: creationDraftId,
              });
              useWorkspaceDraftSubmissionStore.getState().setPlacement({
                serverId: selectedServerId,
                draftKey,
                placement: {
                  creationId: creationDraftId,
                  sourceDirectory: selectedSourceDirectory ?? undefined,
                  ...(composerSetup
                    ? { composerSetup: WorkspaceDraftTabSetupStorageSchema.parse(composerSetup) }
                    : {}),
                  target: {
                    serverId: selectedServerId,
                    projectId: selectedProject
                      ? getHostProjectId(selectedProject, selectedServerId)
                      : null,
                  },
                  state: {
                    ...admittedSetup,
                    manualIsolation: effectiveIsolation,
                    pickerSelection: {
                      ...admittedSetup.pickerSelection,
                      selectedItem: admittedBase,
                    },
                  },
                },
              });
              if (input.withInitialAgent && draftContextScopeKey && creationDraftId !== draftId) {
                // Reloading /new restores fork history from the route draft, even after its ID rotates.
                await useWorkspaceAttachmentsStore.checkpoint({ scopeKey: draftContextScopeKey });
              }
              await workspaceDraftSetups.checkpoint({ draftId });
              if (refreshDestination) await input.checkpointCorrectedDraft?.();
            },
          }),
      });
      const result = { ...normalizedWorkspace, retirementOwner };
      setCreationResult(result);
      return result;
    },
    [
      creationIdentity,
      creationResult,
      draftContextScopeKey,
      draftId,
      draftKey,
      effectiveIsolation,
      launchTarget,
      mergeWorkspaces,
      projectChoice,
      queryClient,
      selectedItem,
      selectedProject,
      selectedServerId,
      selectedSourceDirectory,
      setup,
      supportsWorkspaceMultiplicity,
      t,
      withConnectedClient,
      workingDirectory,
      workspaceStart,
    ],
  );

  const handleSubmitNewWorkspace = useCallback(
    async (payload: MessagePayload) => {
      try {
        const submittedComposerState = composerState
          ? {
              ...composerState,
              metadata: { ...useDraftStore.getState().metadataByDraftKey[draftKey] },
            }
          : composerState;
        const submittedSetup = submittedComposerState?.selectedProvider
          ? buildWorkspaceDraftSetupFromComposer({
              cwd: forkDraftSetup?.setup.cwd ?? payload.cwd,
              provider: submittedComposerState.selectedProvider,
              composerState: submittedComposerState,
            })
          : undefined;
        if (draftId && submittedSetup) {
          useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
            draftId,
            sourceDirectory: forkDraftSetup?.sourceDirectory ?? selectedSourceDirectory,
            setup: submittedSetup,
          });
        }
        const consumeCapturedDraft = captureWorkspaceDraftCleanup({
          serverId: selectedServerId,
          sourceDraftId: draftId,
          draftKey,
          clearDraft: (lifecycle) => clearChatDraft(lifecycle, { preserveCreation: true }),
          draftContextScopeKey,
        });
        setErrorMessage(null);
        await workspaceDraftSetups.checkpoint({ draftId });
        await composerState?.persistFormPreferences();
        await updateFormPreferences({ launchTarget });
        const emptyWorkspace = isEmptyWorkspaceSubmission(payload);
        setPendingAction(emptyWorkspace ? "empty" : "chat");
        const creationDraftId = await prepareDraftCreation({
          serverId: selectedServerId,
          draftKey,
          proposedId: draftId ?? generateDraftId(),
        });
        if (emptyWorkspace) {
          let outcome: SubmitOutcome = "background";
          const clearConsumedDraft = () => consumeCapturedDraft(creationDraftId);
          await runCreateEmptyWorkspace({
            payload,
            ensureWorkspace: async (request) =>
              (await ensureWorkspace(request, creationDraftId)).workspace,
            serverId: selectedServerId,
            retireWorkspace: async (workspaceId) => {
              await draftCreations.retireWorkspace({
                serverId: selectedServerId,
                draftId: creationDraftId,
                workspaceId,
                retire: clearConsumedDraft,
              });
            },
            navigate: (targetServerId, workspaceId) => {
              if (!isStillOnCreateScreen()) {
                return;
              }
              outcome = "navigated";
              leaveFullscreen();
              navigateToWorkspace({ serverId: targetServerId, workspaceId });
            },
          });
          await flushDraftPersistStorage();
          setCreationResult({ workspace: null });
          setCreationIdentity({ worktreeSlug: createNameId() });
          // Nothing navigated, so this screen may still be mounted under another route. Release
          // the pending lock it would otherwise keep forever.
          if (outcome === "background") {
            setPendingAction(null);
          }
          return;
        }

        const outcome = await runCreateChatAgent({
          clearConsumedDraft: (mode) => consumeCapturedDraft(creationDraftId, mode),
          payload,
          composerState: submittedComposerState,
          forkDraftSetup,
          ensureWorkspace: (request) =>
            ensureWorkspace(request, creationDraftId, draftId ? undefined : submittedSetup),
          serverId: selectedServerId,
          draftKey,
          draftId: creationDraftId,
          sourceDraftId: draftId,
          draftContextScopeKey,
          supportsForgeSearch,
          resolveClient: withConnectedClient,
          isStillOnCreateScreen,
          labels: {
            composerStateRequired: t("newWorkspace.errors.composerStateRequired"),
            selectModel: t("newWorkspace.errors.selectModel"),
          },
        });
        if (outcome === "background") {
          setPendingAction(null);
        }
      } catch (error) {
        const message = toErrorMessage(error);
        setPendingAction(null);
        setErrorMessage(message);
        if (!isStillOnCreateScreen()) {
          toast.error(message);
        }
      }
    },
    [
      composerState,
      draftContextScopeKey,
      draftId,
      clearChatDraft,
      draftKey,
      ensureWorkspace,
      forkDraftSetup,
      isStillOnCreateScreen,
      launchTarget,
      leaveFullscreen,
      selectedServerId,
      selectedSourceDirectory,
      supportsForgeSearch,
      t,
      toast,
      updateFormPreferences,
      withConnectedClient,
    ],
  );

  const { replaceText: setTerminalPrompt } = terminalDraft;
  const handleSubmitTerminalLaunch = useCallback(
    async (payload: MessagePayload) => {
      try {
        setErrorMessage(null);
        await updateFormPreferences({ launchTarget });
        setPendingAction("terminal");
        let outcome: SubmitOutcome = "background";
        let terminalIdentity: (WorkspaceRetirementOwner & { workspaceId: string }) | undefined;
        await runCreateTerminalWorkspace({
          cwd: workingDirectory ?? "",
          prompt: payload.text,
          profile: selectedTerminalProfile,
          profileName: selectedTerminalProfile?.name,
          ensureWorkspace: async (request) => {
            const { workspace: readyWorkspace, retirementOwner } = await ensureWorkspace(request);
            if (retirementOwner)
              terminalIdentity = { ...retirementOwner, workspaceId: readyWorkspace.id };
            return readyWorkspace;
          },
          createTerminal: async (input) => {
            const connectedClient = withConnectedClient();
            const createdTerminal = await connectedClient.createTerminal(
              input.workspaceDirectory,
              input.name,
              undefined,
              {
                command: input.command,
                args: input.args,
                workspaceId: input.workspaceId,
                defaultColors: getActiveTerminalDefaultColors(),
              },
            );
            const terminal = createdTerminal.terminal;
            if (!terminal) {
              throw new Error(
                createdTerminal.error ?? t("newWorkspace.errors.createWorktreeFailed"),
              );
            }
            queryClient.setQueryData<ListTerminalsPayload>(
              buildTerminalsQueryKey(selectedServerId, input.workspaceDirectory, input.workspaceId),
              (current) =>
                upsertCreatedTerminalPayload({
                  current,
                  terminal,
                  workspaceDirectory: input.workspaceDirectory,
                }),
            );
            return { terminalId: terminal.id };
          },
          sendTerminalInput: (terminalId, data) => {
            withConnectedClient().sendTerminalInput(terminalId, { type: "input", data });
          },
          serverId: selectedServerId,
          // The terminal is spawned and fed its command before this runs, so skipping the
          // navigation costs nothing: it is standalone, and `reconcileTabs` auto-opens standalone
          // terminals when the workspace is next visited.
          navigate: (targetServerId, workspaceId, target) => {
            if (!isStillOnCreateScreen()) {
              return;
            }
            outcome = "navigated";
            leaveFullscreen();
            navigateToWorkspace({ serverId: targetServerId, workspaceId, target });
          },
        });
        const owner = terminalIdentity;
        if (owner) {
          const retire = () =>
            draftCreations.retireWorkspace({
              ...owner,
              serverId: selectedServerId,
              retire: async () => {
                await useDraftStore.getState().clearDraftCreationId({
                  serverId: selectedServerId,
                  draftKey,
                  expectedId: owner.draftId,
                });
              },
            });
          try {
            await retire();
          } catch (error) {
            console.warn("[NewWorkspace] Could not retire the completed terminal draft", error);
            void retire().catch((retryError) =>
              console.warn("[NewWorkspace] Terminal cleanup retry failed", retryError),
            );
          }
        }
        await flushDraftPersistStorage();
        setCreationResult({ workspace: null });
        setCreationIdentity({ worktreeSlug: createNameId() });
        // A profile that takes no prompt did not use what is typed for the others.
        if (terminalTakesPrompt) {
          setTerminalPrompt("");
        }
        if (outcome === "background") {
          setPendingAction(null);
        }
      } catch (error) {
        const message = toErrorMessage(error);
        setPendingAction(null);
        setErrorMessage(message);
        if (!isStillOnCreateScreen()) {
          toast.error(message);
        }
      }
    },
    [
      draftKey,
      ensureWorkspace,
      isStillOnCreateScreen,
      launchTarget,
      queryClient,
      selectedServerId,
      selectedTerminalProfile,
      setTerminalPrompt,
      t,
      terminalTakesPrompt,
      toast,
      leaveFullscreen,
      updateFormPreferences,
      withConnectedClient,
      workingDirectory,
    ],
  );

  const agentControlsWithDisabled = useMemo(
    () =>
      composerState
        ? {
            ...composerState.agentControls,
            disabled: isPending,
          }
        : undefined,
    [composerState, isPending],
  );

  // The prompt is where the user types; when a field's picker closes, focus returns there rather
  // than to whatever had focus when the picker opened. A terminal profile that takes no prompt
  // shows a read-only command preview, so its pickers keep returning focus to their field.
  const composerFocusRef = useRef<{ focus: () => void } | null>(null);
  const handleComposerFocusInput = useCallback((focus: () => void) => {
    composerFocusRef.current = { focus };
  }, []);

  const formStack = useNewWorkspaceForm({
    isCompact,
    isPending,
    restoreFocusRef: terminalTakesPrompt ? composerFocusRef : undefined,
    pluginItems: (
      <PluginNewWorkspaceItems serverId={selectedServerId} screen={pluginScreen} setup={setup} />
    ),
    project: {
      anchorRef: projectPickerAnchorRef,
      open: openProjectPicker,
      openState: projectPickerOpen,
      onOpenChange: handleProjectPickerOpenChange,
      options: projectPickerOptions,
      projectByOptionId,
      iconDataByProjectViewKey: projectIconDataByProjectViewKey,
      choice: projectChoice,
      selectedOptionId: selectedProjectOptionId,
      selectedServerId,
      supportsWorkspaceMultiplicity,
      onSelect: handleSelectProjectOption,
      onAddProject: handleAddProject,
    },
    host: {
      anchorRef: hostPickerAnchorRef,
      open: openHostPicker,
      openState: hostPickerOpen,
      onOpenChange: handleHostPickerOpenChange,
      allHosts,
      selectedServerId,
      onSelect: handleSelectWorkspaceHost,
      onAddHost: handleAddHost,
    },
    isolation: {
      anchorRef: isolationPickerAnchorRef,
      open: openIsolationPicker,
      openState: isolationPickerOpen,
      onOpenChange: handleIsolationPickerOpenChange,
      choice,
      canCreateWorktree,
      onSelect: setIsolation,
      existingWorktrees,
      existingWorktreePath,
      onChooseExistingWorktree: setup.chooseExistingWorktree,
    },
    base: {
      anchorRef: pickerAnchorRef,
      open: openPicker,
      openState: pickerOpen,
      onOpenChange: handlePickerOpenChange,
      selectedSourceDirectory,
      selectedItem,
      triggerLabel,
      options,
      itemById,
      selectedOptionId,
      onSelect: handleSelectOption,
      setSearchQuery: setPickerSearchQuery,
      isBranchesLoading,
      isBranchesFetching,
      isPrsFetching,
      showRefPicker,
      worktrees: projectWorktrees,
      actionFor: refActionFor,
      onActionChange: setup.chooseRefAction,
      canChooseAction: supportsRefActions,
      changeRequestContext,
    },
    launch: {
      serverId: selectedServerId,
      target: launchTarget,
      onChange: setManualLaunchTarget,
      profiles: terminalProfiles,
      disabled: isPending,
    },
  });

  const importSession = useImportSession({ serverId: selectedServerId, newWorkspace: true });

  const isComposerFullscreen = composerEditing.isFullscreen(isTerminalLaunch);
  const composerCwd = workingDirectory ?? "";
  const composer = isTerminalLaunch ? (
    <Composer
      key="terminal"
      inputMode="terminal"
      editingSession={composerEditing.terminal}
      readOnly={!terminalTakesPrompt}
      placeholder={terminalPlaceholder}
      submitLabel={terminalSubmitLabel}
      agentId={draftKey}
      serverId={selectedServerId}
      dictationTarget={dictationTarget}
      isPaneFocused={isScreenFocused}
      onSubmitMessage={handleSubmitTerminalLaunch}
      allowEmptySubmit={true}
      submitButtonAccessibilityLabel={t("newWorkspace.launch.submit")}
      submitButtonTestID="new-workspace-launch-submit"
      isSubmitLoading={isPending}
      submitBehavior="preserve-and-lock"
      blurOnSubmit={true}
      textSource={terminalText.source}
      onChangeText={terminalDraft.editText}
      textReplacement={terminalText.replacement}
      attachments={NO_TERMINAL_ATTACHMENTS}
      onChangeAttachments={noopChangeAttachments}
      cwd={composerCwd}
      getDraftRevision={getTerminalDraftRevision}
      clearDraft={noopClearDraft}
      autoFocus={terminalTakesPrompt}
      autoFocusKey={launchFocusKey}
      onFocusInput={handleComposerFocusInput}
      error={composerError}
    />
  ) : (
    <Composer
      key="chat"
      editingSession={composerEditing.chat}
      agentId={draftKey}
      serverId={selectedServerId}
      dictationTarget={dictationTarget}
      isPaneFocused={isScreenFocused}
      onSubmitMessage={handleSubmitNewWorkspace}
      allowEmptySubmit={true}
      submitButtonAccessibilityLabel={t("newWorkspace.create")}
      submitButtonTestID="workspace-create-submit"
      submitIcon="return"
      isSubmitLoading={isPending || !chatDraft.isHydrated}
      isSubmitBlocked={isSubmissionInFlight}
      waitForForgeAutoAttachOnSubmit
      submitBehavior="preserve-and-lock"
      blurOnSubmit={true}
      textSource={chatDraft.textSource}
      onChangeText={chatDraft.editText}
      textReplacement={chatDraft.textReplacement}
      attachments={chatDraft.attachments}
      attachmentScopeKeys={visibleDraftContextScopeKeys}
      onChangeAttachments={chatDraft.setAttachments}
      onForgeChangeRequestDetected={handleForgeChangeRequestDetected}
      onForgeChangeRequestAutoAttach={handleForgeChangeRequestAutoAttach}
      cwd={composerCwd}
      getDraftRevision={chatDraft.getRevision}
      clearDraft={handleClearDraft}
      autoFocus
      autoFocusKey={launchFocusKey}
      onFocusInput={handleComposerFocusInput}
      commandDraft={composerState?.commandDraft}
      agentControls={agentControlsWithDisabled}
      error={composerError}
    />
  );
  return (
    <FileDropZone style={styles.container}>
      <NewWorkspaceLayout
        isCompact={isCompact}
        fullscreen={isComposerFullscreen}
        title={t("newWorkspace.title")}
        formStack={formStack}
        onImportSession={importSession.open}
      >
        <DraftHydrationError draft={chatDraft} />
        {composer}
      </NewWorkspaceLayout>
      {importSession.sheet}
    </FileDropZone>
  );
}

/**
 * The setup model, built with what the screen has this render so a plugin item's mount effect can
 * already run commands, and kept current on every commit.
 */
function usePluginSetup(input: {
  draftKey: string;
  serverId: string;
  project: Parameters<typeof getHostProjectId>[0] | null;
  choice: NewWorkspaceProjectChoice["kind"];
  worktrees: SetupInputs["worktrees"];
  supportsMultiplicity: boolean;
  pendingAction: Parameters<typeof isNewWorkspacePending>[0]["pendingAction"];
  isDraftHandoffActive: boolean;
  updatePreferences: ReturnType<typeof useFormPreferences>["updatePreferences"];
  setAttachments: ReturnType<typeof useAgentInputDraft>["setAttachments"];
}) {
  const {
    serverId,
    project,
    choice,
    worktrees,
    supportsMultiplicity,
    pendingAction,
    isDraftHandoffActive,
    updatePreferences,
    setAttachments,
  } = input;
  const worktreeSupport = project
    ? getWorktreeSupportForHostProject({ project, serverId })
    : "unsupported";
  const canCreateWorktree = supportsMultiplicity && worktreeSupport !== "unsupported";
  const locked = isNewWorkspacePending({ pendingAction, isDraftHandoffActive });
  const supportsMetadata = useHostFeature(serverId, "entityMetadata");
  const projectId = project ? getHostProjectId(project, serverId) : null;
  const projectName = project?.projectName ?? null;
  const pluginProject = useMemo(
    () => (projectId && projectName ? { id: projectId, name: projectName } : null),
    [projectId, projectName],
  );
  const supportsRefActions = useHostFeature(serverId, "worktreeRefActions");
  const inputs: SetupInputs = {
    serverId,
    locked,
    placement: setupPlacementOf(choice, pluginProject),
    canCreateWorktree,
    supportsMetadata,
    supportsRefActions,
    worktrees,
  };
  // Both are stable for the life of the screen: preferences write through the query client, and
  // the draft is keyed per mount. A command and a pick run the same effects.
  const [setup] = useState(() => {
    const identity = { serverId, draftKey: input.draftKey };
    const saved = useWorkspaceDraftSubmissionStore.getState().getPlacement(identity);
    const currentId = useDraftStore.getState().getDraftCreationId(identity);
    const placement = saved?.creationId === currentId ? saved : undefined;
    const sameRoot =
      placement?.sourceDirectory &&
      project?.hosts.some(
        (host) =>
          host.serverId === serverId &&
          host.projectId === projectId &&
          host.iconWorkingDir === placement.sourceDirectory,
      );
    return createNewWorkspaceSetup(
      inputs,
      {
        persistIsolation: (isolation) => void updatePreferences({ isolation }),
        syncBaseAttachment: (item) =>
          setAttachments((attachments) => syncPickerPrAttachment({ attachments, item })),
      },
      sameRoot && placement && projectId
        ? { ...placement, target: { serverId, projectId } }
        : placement,
    );
  });
  useLayoutEffect(() => setup.syncInputs(inputs));
  return { setup, pluginProject, canCreateWorktree, isPending: locked };
}

function setupPlacementOf(
  choice: NewWorkspaceProjectChoice["kind"],
  project: { id: string; name: string } | null,
): SetupPlacement {
  if (project) return { kind: "project", ...project };
  if (choice === "no-project") return { kind: "no-project" };
  return { kind: "unset" };
}

/** Terminal and chat launches edit in separate sessions; the screen follows the mounted one. */
function useNewWorkspaceComposerEditing() {
  const terminal = useComposerEditingSession("terminal");
  const chat = useComposerEditingSession("chat");
  const isTerminalFullscreen = useComposerFullscreen(terminal);
  const isChatFullscreen = useComposerFullscreen(chat);
  // The sessions outlive the screen (its draft keeps them), so a launch that leaves
  // the screen also leaves fullscreen; the next draft starts inline.
  const leaveFullscreen = useCallback(() => {
    terminal.setFullscreen(false);
    chat.setFullscreen(false);
  }, [chat, terminal]);
  return {
    terminal,
    chat,
    leaveFullscreen,
    isFullscreen: (isTerminalLaunch: boolean) =>
      isTerminalLaunch ? isTerminalFullscreen : isChatFullscreen,
  };
}

function NewWorkspaceLayout({
  isCompact,
  fullscreen,
  title,
  formStack,
  onImportSession,
  children,
}: {
  isCompact: boolean;
  /** The composer covers the screen; the header leaves and the dock fills the content. */
  fullscreen: boolean;
  title: string;
  formStack: ReactNode;
  onImportSession: () => void;
  children: ReactNode;
}) {
  // In the header on compact layouts, under the composer otherwise.
  const importSessionButton = <ImportSessionButton compact={isCompact} onPress={onImportSession} />;
  // Compact has no title: the fields name themselves. Keeping one ScrollView here
  // preserves formStack identity across compact/wide flips and lets overflowing setup
  // fields scroll without expanding over the empty background above them.
  const setupFields = (
    <ScrollView style={styles.setupScroll} keyboardShouldPersistTaps="handled">
      {isCompact ? null : (
        <View style={styles.composerTitleContainer} pointerEvents="none">
          <Text style={styles.composerTitle}>{title}</Text>
        </View>
      )}
      {formStack}
    </ScrollView>
  );
  return (
    <>
      {fullscreen ? null : (
        <MenuHeader
          borderless
          testID="new-workspace-header"
          rightContent={isCompact ? importSessionButton : undefined}
        />
      )}
      <View style={styles.content}>
        <TitlebarDragRegion />
        <ComposerDock centered={!isCompact} fullscreen={fullscreen}>
          {setupFields}
          <>
            {children}
            {isCompact || fullscreen ? null : importSessionButton}
          </>
        </ComposerDock>
      </View>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
    userSelect: "none",
  },
  content: {
    position: "relative",
    flex: 1,
  },
  setupScroll: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  composerTitleContainer: {
    marginBottom: theme.spacing[8],
    paddingLeft: theme.spacing[6],
    paddingRight: theme.spacing[4],
  },
  composerTitle: {
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
  },
}));

/**
 * The ref picker's branch, change-request, and forge-wording queries. Default branch suggestions
 * and forge wording warm while the picker trigger is visible so the first open paints settled;
 * change-request search stays gated on opening the picker.
 */
function useRefPickerQueries(input: {
  client: ReturnType<typeof useHostRuntimeClient>;
  clientReady: boolean;
  serverId: string;
  sourceDirectory: string | null;
  pickerOpen: boolean;
  showRefPicker: boolean;
  isScreenFocused: boolean;
  debouncedSearchQuery: string;
  supportsForgeSearch: boolean;
  selectedItem: PickerItem | null;
}) {
  const {
    client,
    clientReady,
    serverId,
    sourceDirectory,
    pickerOpen,
    showRefPicker,
    isScreenFocused,
    debouncedSearchQuery,
    supportsForgeSearch,
    selectedItem,
  } = input;
  const hasDirectory = sourceDirectory !== null;
  const pickerQueryEnabled = pickerOpen && clientReady && hasDirectory;
  const warmEnabled = showRefPicker && isScreenFocused && clientReady && hasDirectory;
  const branchSuggestionsEnabled =
    (pickerOpen || (warmEnabled && debouncedSearchQuery === "")) && clientReady && hasDirectory;

  const branchSuggestionsQuery = useHostQuery({
    serverId,
    queryKey: ["branch-suggestions", serverId, sourceDirectory, debouncedSearchQuery],
    read: async (hostClient) => {
      if (!sourceDirectory) {
        throw new Error("Choose a project");
      }
      return hostClient.getBranchSuggestions({
        cwd: sourceDirectory,
        query: debouncedSearchQuery || undefined,
        limit: 20,
      });
    },
    // Keep the previous result while typing a search query in the same project so rows do not
    // blank out mid-search, without carrying branches across project or host switches.
    placeholderData: (previousData, previousQuery) => {
      const prevKey = previousQuery?.queryKey;
      if (Array.isArray(prevKey) && prevKey[1] === serverId && prevKey[2] === sourceDirectory) {
        return previousData;
      }
      return undefined;
    },
    enabled: branchSuggestionsEnabled,
    dataShape: "value",
    staleTimeMs: 15_000,
    refetchOnMount: false,
  });

  const changeRequestContext = useChangeRequestContext({
    serverId,
    cwd: sourceDirectory,
    pickerOpen: pickerQueryEnabled || warmEnabled,
    selectedItem,
  });

  const githubPrSearchQuery = useForgeSearchQuery({
    client,
    serverId,
    cwd: sourceDirectory ?? "",
    query: debouncedSearchQuery,
    kinds: ["change_request"],
    supportsForgeSearch,
    enabled: pickerQueryEnabled,
  });

  const branchDetails = useMemo(
    () => normalizeBranchDetails(branchSuggestionsQuery.data),
    [branchSuggestionsQuery.data],
  );
  const forgeSearchAuthenticated =
    !githubPrSearchQuery.data || githubPrSearchQuery.data.authState === "authenticated";
  const prItems: ForgeSearchItem[] = useMemo(() => {
    if (!forgeSearchAuthenticated) return [];
    return githubPrSearchQuery.data?.items ?? [];
  }, [forgeSearchAuthenticated, githubPrSearchQuery.data?.items]);

  return {
    branchDetails,
    prItems,
    changeRequestContext,
    isBranchesLoading:
      branchSuggestionsQuery.data === undefined && branchSuggestionsQuery.isFetching,
    isBranchesFetching: branchSuggestionsQuery.isFetching,
    isPrsFetching: githubPrSearchQuery.isFetching,
  };
}

/**
 * The project's forge names its change requests: pull requests, or merge requests on GitLab.
 * The forge is looked up while the ref picker is shown or a change request is chosen.
 */
function useChangeRequestContext(input: {
  serverId: string;
  cwd: string | null;
  pickerOpen: boolean;
  selectedItem: PickerItem | null;
}): "mr" | undefined {
  const { forge } = useCheckoutPrStatusQuery({
    serverId: input.serverId,
    cwd: input.cwd ?? "",
    enabled: input.pickerOpen || input.selectedItem?.kind === "github-pr",
  });
  return getForgePresentation(forge).changeRequestContext;
}
