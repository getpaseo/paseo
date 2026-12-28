import { useCallback, useEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { useFocusEffect } from "expo-router/react-navigation";
import { StyleSheet } from "react-native-unistyles";
import { useMutation, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useHostQuery } from "@/data/host-query";
import equal from "fast-deep-equal";
import * as Clipboard from "expo-clipboard";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import Plus from "lucide-react-native/icons/plus";
import { ProjectIconView } from "@/components/project-icon-view";
import type {
  PaseoConfigRaw,
  PaseoConfigRevision,
  ProjectConfigRpcError,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Alert } from "@/components/ui/alert";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Switch } from "@/components/ui/switch";
import { TitleEditButton } from "@/components/ui/title-edit-button";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { ProjectEditSheet } from "@/components/project-edit-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SettingsGroup } from "@/components/settings/headings/settings-group";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import type { PageTitleParent } from "@/components/page-layout";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  SettingsCard,
  SettingsDetailHeader,
  SettingsDetailRow,
  SettingsIconButton,
  SettingsIconButtons,
  SettingsRow,
} from "@/components/settings";
import {
  useLeaveAfterOwnAction,
  useSettingsUnsavedChanges,
} from "@/components/settings/unsaved-changes";
import { useProjects } from "@/hooks/use-projects";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import type { ProjectEditFormSnapshot } from "@/projects/edit-form";
import { useProjectIcons } from "@/projects/icons";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useRemoveProject } from "@/projects/use-remove-project";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { HostOfflineConnectionBanner } from "@/screens/settings/host-page";
import { useToast } from "@/contexts/toast-context";
import { forgeFromRemoteUrl } from "@/git/forge";
import { buildForgeRepositoryUrl } from "@/git/forge-url";
import { useCheckoutStatusQuery } from "@/git/use-status-query";
import { confirmDialog } from "@/utils/confirm-dialog";
import { openExternalUrl } from "@/utils/open-external-url";
import { openDesktopTarget, useDesktopOpenTargets } from "@/workspace/desktop-open-targets";
import {
  applyDraftToConfig,
  configToDraft,
  METADATA_PROMPT_KEYS,
  type LifecycleOriginalKind,
  type MetadataPromptKey,
  type ProjectConfigDraft,
  type ProjectScriptDraft,
} from "@/utils/project-config-form";
import {
  getProjectHostEntry,
  getProjectSummaryForHostProject,
  type ProjectHostEntry,
  type ProjectSummary,
} from "@/utils/projects";

const SCRIPT_SERVICE_TYPE = "service";

const ICON_SIZE = 14;

interface MetadataPromptField {
  titleKey: string;
  placeholderKey: string;
  sectionTestID: string;
  inputTestID: string;
}

const METADATA_PROMPT_FIELDS: Record<MetadataPromptKey, MetadataPromptField> = {
  branchName: {
    titleKey: "settings.project.metadata.branchName",
    placeholderKey: "settings.project.metadata.branchNamePlaceholder",
    sectionTestID: "metadata-prompt-branch-name-section",
    inputTestID: "metadata-prompt-branch-name-input",
  },
  commitMessage: {
    titleKey: "settings.project.metadata.commitMessage",
    placeholderKey: "settings.project.metadata.commitMessagePlaceholder",
    sectionTestID: "metadata-prompt-commit-message-section",
    inputTestID: "metadata-prompt-commit-message-input",
  },
  pullRequest: {
    titleKey: "settings.project.metadata.pullRequest",
    placeholderKey: "settings.project.metadata.pullRequestPlaceholder",
    sectionTestID: "metadata-prompt-pull-request-section",
    inputTestID: "metadata-prompt-pull-request-input",
  },
};

const WORKTREE_DOCS_URL = "https://paseo.sh/docs/worktrees";

type ReadProjectConfigData = Awaited<ReturnType<DaemonClient["readProjectConfig"]>>;

export interface ProjectSettingsScreenProps {
  serverId: string;
  projectId: string;
  onBackToProjects: () => void;
}

interface ActiveProjectTarget {
  key: string;
  project: ProjectSummary;
  selectedHost: ProjectHostEntry;
  client: DaemonClient | null;
}

export default function ProjectSettingsScreen({
  serverId,
  projectId,
  onBackToProjects,
}: ProjectSettingsScreenProps) {
  const { projects } = useProjects();
  const project = useMemo(
    () => getProjectSummaryForHostProject(projects, serverId, projectId),
    [projectId, projects, serverId],
  );
  const selectedHost = getProjectHostEntry(project, serverId, projectId);
  const selectedSnapshot = useHostRuntimeSnapshot(serverId);
  const isHostGone =
    Boolean(serverId) &&
    (selectedSnapshot?.connectionStatus === "offline" ||
      selectedSnapshot?.connectionStatus === "error");

  const client = useHostRuntimeClient(serverId);
  const hasValidTarget =
    selectedHost !== undefined &&
    selectedHost.serverId.trim().length > 0 &&
    selectedHost.repoRoot.trim().length > 0;
  const targetKey = `${serverId}:${projectId}`;
  const liveTarget = useMemo<ActiveProjectTarget | null>(
    () =>
      project && selectedHost && hasValidTarget
        ? { key: targetKey, project, selectedHost, client }
        : null,
    [client, hasValidTarget, project, selectedHost, targetKey],
  );
  // Snapshot the target only while a removal is active or unwinding so live project-list
  // updates never flash NoProject before navigation settles, without double-rendering on updates.
  const [removalHold, setRemovalHold] = useState<{
    target: ActiveProjectTarget;
    done: boolean;
  } | null>(null);
  const heldTarget = removalHold?.target.key === targetKey ? removalHold : null;
  const shownTarget = liveTarget ?? heldTarget?.target ?? null;
  const activeHosts = useMemo(
    () =>
      shownTarget
        ? [
            {
              serverId: shownTarget.selectedHost.serverId,
              projectId: shownTarget.selectedHost.projectId,
            },
          ]
        : [],
    [shownTarget],
  );
  const activeDisplayName = shownTarget?.selectedHost.projectName ?? "";
  const leaveAfterOwnAction = useLeaveAfterOwnAction();
  const handleRemoved = useCallback(
    () => leaveAfterOwnAction(onBackToProjects),
    [leaveAfterOwnAction, onBackToProjects],
  );
  const { isRemoving, removeProject } = useRemoveProject({
    displayName: activeDisplayName,
    hosts: activeHosts,
    targetKey,
    onRemoved: handleRemoved,
  });
  const handlePressRemove = useCallback(() => {
    const captured = liveTarget;
    if (captured) {
      setRemovalHold({ target: captured, done: false });
    }
    void (async () => {
      const outcome = await removeProject();
      if (outcome === "canceled" || outcome === "failed") {
        setRemovalHold((current) => (current?.target.key === captured?.key ? null : current));
      } else if (outcome === "removed" && captured) {
        setRemovalHold((current) =>
          current?.target.key === captured.key ? { target: captured, done: true } : current,
        );
      }
    })();
  }, [liveTarget, removeProject]);

  if (!shownTarget) {
    return <NoProject onBackToProjects={onBackToProjects} />;
  }

  return (
    <ProjectSettingsBody
      key={shownTarget.key}
      project={shownTarget.project}
      selectedHost={shownTarget.selectedHost}
      client={shownTarget.client}
      isHostGone={isHostGone}
      isRemoving={isRemoving || Boolean(heldTarget?.done)}
      onRemoveProject={handlePressRemove}
      onBackToProjects={onBackToProjects}
    />
  );
}

/** A project page with no project to name: the title is the way back to Projects. */
function NoProject({ onBackToProjects }: { onBackToProjects: () => void }) {
  const parent = useProjectsParent(onBackToProjects);
  return (
    <>
      <SettingsDetailHeader parent={parent} />
      <NoEditableTarget onBackToProjects={onBackToProjects} />
    </>
  );
}

function NoEditableTarget({ onBackToProjects }: { onBackToProjects: () => void }) {
  const { t } = useTranslation();
  // The compact back header already goes back to Projects.
  const isCompact = useIsCompactFormFactor();
  return (
    <View style={styles.noTargetContainer}>
      <Text style={styles.noTargetText}>{t("settings.project.noEditableTarget")}</Text>
      {isCompact ? null : (
        <Button
          testID="project-settings-back-button"
          onPress={onBackToProjects}
          variant="secondary"
        >
          {t("settings.project.backToProjects")}
        </Button>
      )}
    </View>
  );
}

/** Projects as the first part of a project page's title, which goes back to the list. */
function useProjectsParent(onPress: () => void): PageTitleParent {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      label: t("settings.projects"),
      accessibilityLabel: t("settings.project.backToProjects"),
      onPress,
      testID: "project-settings-back-link",
    }),
    [onPress, t],
  );
}

interface ProjectSettingsBodyProps {
  project: ProjectSummary;
  selectedHost: ProjectHostEntry;
  client: DaemonClient | null;
  isHostGone: boolean;
  isRemoving: boolean;
  onRemoveProject: () => void;
  onBackToProjects: () => void;
}

function ProjectSettingsBody({
  project,
  selectedHost,
  client,
  isHostGone,
  isRemoving,
  onRemoveProject,
  onBackToProjects,
}: ProjectSettingsBodyProps) {
  const { t } = useTranslation();
  const isOffline = !selectedHost.isOnline || isHostGone || !client;
  const [isEditSheetOpen, setIsEditSheetOpen] = useState(false);
  const [editSessionId, setEditSessionId] = useState(0);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [isFormDirty, setIsFormDirty] = useState(false);
  const openEditSheet = useCallback(() => {
    setEditSessionId((id) => id + 1);
    setIsEditSheetOpen(true);
  }, []);
  const closeEditSheet = useCallback(() => setIsEditSheetOpen(false), []);
  const queryKey = useMemo(
    () => ["project-config", selectedHost.serverId, selectedHost.repoRoot] as const,
    [selectedHost.serverId, selectedHost.repoRoot],
  );

  const readQuery = useHostQuery({
    serverId: selectedHost.serverId,
    queryKey,
    read: (hostClient) => hostClient.readProjectConfig(selectedHost.repoRoot),
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    refetchOnMount: false,
    retry: false,
  });
  const refetchProjectConfig = readQuery.refetch;
  useFocusEffect(
    useCallback(() => {
      if (!isOffline) {
        void refetchProjectConfig();
      }
    }, [isOffline, refetchProjectConfig]),
  );

  const data = readQuery.data;
  const supportsCustomIcon = useHostFeature(selectedHost.serverId, "projectCustomIcon");
  const customIconRevision = selectedHost.customIconRevision ?? null;
  const projectIconTargets = useMemo(() => {
    const target = createProjectIconTarget({
      projectViewKey: project.viewKey,
      placement: { ...selectedHost, iconWorkingDir: selectedHost.repoRoot },
    });
    return target ? [target] : [];
  }, [project.viewKey, selectedHost]);
  const projectIcons = useProjectIcons({ projects: projectIconTargets });
  const projectIconDataUri = projectIcons.get(project.viewKey) ?? null;
  const editSnapshot = useMemo<ProjectEditFormSnapshot>(
    () => ({
      projectName: selectedHost.projectName,
      projectCustomName: selectedHost.projectCustomName,
      hasCustomIcon: customIconRevision !== null,
      currentIconDataUri: projectIconDataUri,
    }),
    [
      customIconRevision,
      projectIconDataUri,
      selectedHost.projectCustomName,
      selectedHost.projectName,
    ],
  );
  const liveLoaded = useMemo(
    () =>
      data?.ok
        ? {
            config: data.config ?? {},
            revision: data.revision,
            hasUncommittedWorktreeSetupChanges: data.hasUncommittedWorktreeSetupChanges === true,
          }
        : null,
    [data],
  );
  // Keep the last valid loaded config while the user has unsaved edits so a failed reconnect read
  // (e.g. invalid JSON written by another editor) surfaces the read error without discarding drafts.
  const retainedLoaded = useRetainedValue(liveLoaded, liveLoaded !== null);
  const activeLoaded = liveLoaded ?? (isFormDirty ? retainedLoaded : null);
  const loadedConfig: PaseoConfigRaw | null = activeLoaded?.config ?? null;
  const loadedRevision: PaseoConfigRevision | null = activeLoaded?.revision ?? null;
  const hasUncommittedWorktreeSetupChanges =
    activeLoaded?.hasUncommittedWorktreeSetupChanges === true;
  const readError: ProjectConfigRpcError | null = data && !data.ok ? data.error : null;

  const handleReload = useCallback(() => {
    void readQuery.refetch().then((result) => {
      if (result.status === "success" && result.data?.ok) {
        setIsFormDirty(false);
        setReloadVersion((current) => current + 1);
      }
      return undefined;
    });
  }, [readQuery]);
  const parent = useProjectsParent(onBackToProjects);
  const titleIcon = useMemo(
    () => (
      <ProjectTitleIcon
        iconDataUri={projectIconDataUri}
        projectName={selectedHost.projectName}
        projectViewKey={project.viewKey}
      />
    ),
    [project.viewKey, projectIconDataUri, selectedHost.projectName],
  );
  const editButton = useMemo(
    () => (
      <TitleEditButton
        label={t("settings.project.edit.title")}
        onPress={openEditSheet}
        disabled={isOffline}
        testID="project-edit-button"
      />
    ),
    [isOffline, openEditSheet, t],
  );

  return (
    <View role="main">
      <SettingsDetailHeader
        parent={parent}
        icon={titleIcon}
        title={selectedHost.projectName}
        trailing={editButton}
      />

      <ProjectDetailsGroup selectedHost={selectedHost} />

      <ProjectEditSheet
        // A new instance per open seeds the form from the project as it stands now.
        key={`${selectedHost.serverId}:${selectedHost.projectId}:${editSessionId}`}
        visible={isEditSheetOpen}
        onClose={closeEditSheet}
        serverId={selectedHost.serverId}
        projectId={selectedHost.projectId}
        projectViewKey={project.viewKey}
        client={client}
        isOffline={isOffline}
        supportsCustomIcon={supportsCustomIcon}
        snapshot={editSnapshot}
      />

      <HostOfflineConnectionBanner
        serverId={selectedHost.serverId}
        showFallback={isOffline && Boolean(loadedConfig)}
        title={t("workspace.terminal.hostDisconnected")}
        testID="project-settings-offline-alert"
      />

      {renderContent({
        readQuery,
        loadedConfig,
        loadedRevision,
        hasUncommittedWorktreeSetupChanges,
        readError,
        selectedHost,
        queryKey,
        client,
        onReload: handleReload,
        onDirtyChange: setIsFormDirty,
        reloadVersion,
        isOffline,
        onBackToProjects,
      })}

      {!readQuery.isLoading && (!isOffline || Boolean(loadedConfig)) ? (
        <ProjectDangerZone removing={isRemoving} disabled={isOffline} onRemove={onRemoveProject} />
      ) : null}
    </View>
  );
}

function ProjectDetailsGroup({ selectedHost }: { selectedHost: ProjectHostEntry }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { serverId, serverName, repoRoot } = selectedHost;
  const isLocalExecution = useIsLocalDaemon(serverId);
  const { targets } = useDesktopOpenTargets({ isLocalExecution });
  const fileManager = targets.find((target) => target.kind === "file-manager");
  const { status, refetch: refetchCheckoutStatus } = useCheckoutStatusQuery({
    serverId,
    cwd: repoRoot,
  });
  // Project roots without an active workspace do not receive checkout status pushes.
  useFocusEffect(
    useCallback(() => {
      void refetchCheckoutStatus({ cancelRefetch: false });
    }, [refetchCheckoutStatus]),
  );
  const repositoryUrl = status?.isGit
    ? buildForgeRepositoryUrl(forgeFromRemoteUrl(status.remoteUrl), status)
    : null;
  const { mutate: openFileManager, isPending: isOpeningSourceDirectory } = useMutation({
    mutationFn: (editorId: string) => openDesktopTarget({ editorId, workspacePath: repoRoot }),
    onError: () => toast.error(t("sidebar.project.actions.openFolderFailed")),
  });

  const copySourceDirectory = useCallback(async () => {
    try {
      if (await Clipboard.setStringAsync(repoRoot)) {
        toast.copied(t("common.states.copied"));
        return;
      }
    } catch {
      // Some platforms throw on clipboard failure, others return false.
    }
    toast.error(t("common.errors.unableToCopy"));
  }, [repoRoot, t, toast]);

  const openSourceDirectory = useCallback(() => {
    if (fileManager) {
      openFileManager(fileManager.id);
    }
  }, [fileManager, openFileManager]);

  const openRepository = useCallback(() => {
    if (repositoryUrl) {
      void openExternalUrl(repositoryUrl).catch(() =>
        toast.error(t("settings.project.details.openRepositoryFailed")),
      );
    }
  }, [repositoryUrl, t, toast]);

  return (
    <SettingsGroup title={t("settings.project.details.title")} testID="project-details-section">
      <SettingsCard>
        <SettingsRow label={t("settings.groups.host")} hint={serverName} />
        <SettingsRow label={t("settings.project.details.sourceDirectory")} hint={repoRoot}>
          <View style={styles.sourceDirectoryActions}>
            <Button
              variant="outline"
              accessibilityLabel={t("settings.project.details.copySourceDirectory")}
              onPress={copySourceDirectory}
            >
              {t("common.actions.copy")}
            </Button>
            {fileManager ? (
              <Button
                variant="outline"
                loading={isOpeningSourceDirectory}
                onPress={openSourceDirectory}
              >
                {t("workspace.fileActions.openIn", { target: fileManager.label })}
              </Button>
            ) : null}
          </View>
        </SettingsRow>
        {repositoryUrl ? (
          <SettingsDetailRow
            label={t("settings.project.details.repository")}
            hint={repositoryUrl}
            external
            onPress={openRepository}
          />
        ) : null}
      </SettingsCard>
    </SettingsGroup>
  );
}

function ProjectDangerZone({
  removing,
  disabled,
  onRemove,
}: {
  removing: boolean;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection
      title={t("settings.project.dangerZone")}
      testID="project-settings-danger-zone"
      flush
    >
      <SettingsCard>
        <SettingsRow
          label={t("sidebar.project.actions.remove")}
          hint={t("settings.project.removeHint")}
        >
          <Button
            variant="outline"
            onPress={onRemove}
            loading={removing}
            disabled={removing || disabled}
            testID="project-settings-remove-button"
          >
            {removing
              ? t("sidebar.project.actions.removing")
              : t("sidebar.project.confirmations.removeConfirm")}
          </Button>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

interface RenderContentInput {
  readQuery: UseQueryResult<ReadProjectConfigData>;
  loadedConfig: PaseoConfigRaw | null;
  loadedRevision: PaseoConfigRevision | null;
  hasUncommittedWorktreeSetupChanges: boolean;
  readError: ProjectConfigRpcError | null;
  selectedHost: ProjectHostEntry;
  queryKey: readonly [string, string, string];
  client: DaemonClient | null;
  onReload: () => void;
  onDirtyChange: (isDirty: boolean) => void;
  reloadVersion: number;
  isOffline: boolean;
  onBackToProjects: () => void;
}

function renderContent({
  readQuery,
  loadedConfig,
  loadedRevision,
  hasUncommittedWorktreeSetupChanges,
  readError,
  selectedHost,
  queryKey,
  client,
  onReload,
  onDirtyChange,
  reloadVersion,
  isOffline,
  onBackToProjects,
}: RenderContentInput) {
  if (readQuery.isLoading && !loadedConfig) {
    return (
      <View style={styles.centered}>
        <LoadingSpinner color={ResolveSpinnerColor()} />
      </View>
    );
  }

  if (isOffline && !loadedConfig) {
    return <NoEditableTarget onBackToProjects={onBackToProjects} />;
  }

  if (readQuery.isError && !loadedConfig) {
    return <ReadFailureCallout kind="transport" error={readQuery.error} onReload={onReload} />;
  }

  if (readError && !loadedConfig) {
    return <ReadFailureCallout kind={readError.code} error={null} onReload={onReload} />;
  }

  if (!loadedConfig) {
    return (
      <View style={styles.centered}>
        <LoadingSpinner color={ResolveSpinnerColor()} />
      </View>
    );
  }

  let inlineReadFailure: React.ReactNode = null;
  if (!isOffline && readQuery.isError) {
    inlineReadFailure = (
      <ReadFailureCallout kind="transport" error={readQuery.error} onReload={onReload} />
    );
  } else if (!isOffline && readError) {
    inlineReadFailure = (
      <ReadFailureCallout kind={readError.code} error={null} onReload={onReload} />
    );
  }

  // Key on target + explicit Reload only, never on host revision: a background reconnect refetch
  // with a newer revision must not unmount a dirty offline draft before Save checks staleness.
  const formKey = `${selectedHost.serverId}::${selectedHost.repoRoot}::${reloadVersion}`;
  return (
    <>
      {inlineReadFailure}
      <ProjectConfigForm
        key={formKey}
        baseConfig={loadedConfig}
        revision={loadedRevision}
        hasUncommittedWorktreeSetupChanges={hasUncommittedWorktreeSetupChanges}
        repoRoot={selectedHost.repoRoot}
        queryKey={queryKey}
        client={client}
        isOffline={isOffline}
        onReload={onReload}
        onDirtyChange={onDirtyChange}
      />
    </>
  );
}

function revisionToKey(revision: PaseoConfigRevision | null): string {
  if (!revision) return "none";
  return `${revision.mtimeMs}-${revision.size}`;
}

interface ReadFailureCalloutProps {
  kind: "transport" | ProjectConfigRpcError["code"];
  error: unknown;
  onReload: () => void;
}

function ReadFailureCallout({ kind, error, onReload }: ReadFailureCalloutProps) {
  const { t } = useTranslation();
  const { testID, title, description } = resolveReadFailureCopy({
    kind,
    error,
    t,
  });
  return (
    <View style={styles.errorBlock}>
      <Alert size="md" testID={testID} variant="error" title={title} description={description}>
        <Button testID={`${testID}-action-0`} onPress={onReload} variant="outline">
          {t("settings.project.actions.reload")}
        </Button>
      </Alert>
    </View>
  );
}

function resolveReadFailureCopy(input: {
  kind: ReadFailureCalloutProps["kind"];
  error: unknown;
  t: TFunction;
}): { testID: string; title: string; description: string } {
  if (input.kind === "invalid_project_config") {
    return {
      testID: "invalid-callout",
      title: input.t("settings.project.readFailures.invalidTitle"),
      description: input.t("settings.project.readFailures.invalidDescription"),
    };
  }
  if (input.kind === "project_not_found") {
    return {
      testID: "project-not-found-callout",
      title: input.t("settings.project.readFailures.missingTitle"),
      description: input.t("settings.project.readFailures.missingSingleHost"),
    };
  }
  if (input.kind === "transport") {
    const detail = errorToDetail(input.error);
    return {
      testID: "read-transport-callout",
      title: input.t("settings.project.readFailures.transportTitle"),
      description: detail ?? input.t("settings.project.readFailures.transportFallback"),
    };
  }
  return {
    testID: "read-failed-callout",
    title: input.t("settings.project.readFailures.failedTitle"),
    description: input.t("settings.project.readFailures.failedDescription"),
  };
}

function errorToDetail(error: unknown): string | null {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return null;
}

interface ProjectConfigFormProps {
  baseConfig: PaseoConfigRaw;
  revision: PaseoConfigRevision | null;
  hasUncommittedWorktreeSetupChanges: boolean;
  repoRoot: string;
  queryKey: readonly [string, string, string];
  client: DaemonClient | null;
  isOffline: boolean;
  onReload: () => void;
  onDirtyChange: (isDirty: boolean) => void;
}

function ProjectConfigForm({
  baseConfig,
  revision,
  hasUncommittedWorktreeSetupChanges,
  repoRoot,
  queryKey,
  client,
  isOffline,
  onReload,
  onDirtyChange,
}: ProjectConfigFormProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const toast = useToast();

  // Held, not rebuilt: `configToDraft` gives scripts new ids on every call, and dirty drafts stay
  // paired with their original base config + revision across background reconnect refetches.
  const [baseState, setBaseState] = useState<{
    config: PaseoConfigRaw;
    revision: PaseoConfigRevision | null;
    draft: ProjectConfigDraft;
    resetKey: number;
  }>(() => {
    const initialDraft = configToDraft(baseConfig);
    return { config: baseConfig, revision, draft: initialDraft, resetKey: 0 };
  });
  const [draft, setDraft] = useState(baseState.draft);
  const isDirty = !equal(draft, baseState.draft);

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  // Adopt a newer host revision only when the user has no unsaved edits.
  if (!isDirty && revisionToKey(revision) !== revisionToKey(baseState.revision)) {
    const nextDraft = configToDraft(baseConfig);
    setBaseState({
      config: baseConfig,
      revision,
      draft: nextDraft,
      resetKey: baseState.resetKey + 1,
    });
    setDraft(nextDraft);
  }

  useSettingsUnsavedChanges({
    isDirty,
    title: t("settings.project.discardTitle"),
    message: t("settings.project.discardMessage"),
    confirmLabel: t("settings.project.discardConfirm"),
  });
  const [writeError, setWriteError] = useState<ProjectConfigRpcError | null>(null);
  const [editingScriptId, setEditingScriptId] = useState<string | null>(null);

  const saveMutation = useMutation({
    mutationFn: async (input: {
      config: PaseoConfigRaw;
      expectedRevision: PaseoConfigRevision | null;
    }) => {
      if (!client || isOffline) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return client.writeProjectConfig({
        repoRoot,
        config: input.config,
        expectedRevision: input.expectedRevision,
      });
    },
    onSuccess: (result) => {
      if (result.ok) {
        const savedConfig = result.config ?? {};
        const nextDraft = configToDraft(savedConfig);
        setBaseState((prev) => ({
          config: savedConfig,
          revision: result.revision,
          draft: nextDraft,
          resetKey: prev.resetKey + 1,
        }));
        setDraft(nextDraft);
        queryClient.setQueryData<ReadProjectConfigData>(queryKey, {
          ok: true,
          config: result.config,
          revision: result.revision,
          requestId: "local-cache",
          repoRoot,
          ...(result.hasUncommittedWorktreeSetupChanges === undefined
            ? {}
            : {
                hasUncommittedWorktreeSetupChanges: result.hasUncommittedWorktreeSetupChanges,
              }),
        });
        setWriteError(null);
        queryClient.invalidateQueries({ queryKey: ["projects"] });
        toast.show(t("settings.project.actions.saved"), { variant: "success" });
      } else {
        setWriteError(result.error);
      }
    },
  });

  const handleSave = useCallback(() => {
    if (writeError?.code === "stale_project_config") return;
    const config = applyDraftToConfig({ draft, base: baseState.config });
    saveMutation.mutate({ config, expectedRevision: baseState.revision });
  }, [draft, baseState.config, baseState.revision, writeError, saveMutation]);

  const handleReload = useCallback(() => {
    setWriteError(null);
    onReload();
  }, [onReload]);

  const updateDraft = useCallback((updater: (draft: ProjectConfigDraft) => ProjectConfigDraft) => {
    setDraft((prev) => updater(prev));
  }, []);

  const handleSetupChange = useCallback(
    (text: string) => updateDraft((d) => ({ ...d, setupText: text })),
    [updateDraft],
  );
  const handleTeardownChange = useCallback(
    (text: string) => updateDraft((d) => ({ ...d, teardownText: text })),
    [updateDraft],
  );

  const handleMetadataPromptChange = useCallback(
    (key: MetadataPromptKey, text: string) =>
      updateDraft((d) => ({
        ...d,
        metadataPrompts: { ...d.metadataPrompts, [key]: text },
      })),
    [updateDraft],
  );

  const handleRemoveScript = useCallback(
    async (script: ProjectScriptDraft) => {
      const ok = await confirmDialog({
        title: t("settings.project.scripts.removeTitle"),
        message: t("settings.project.scripts.removeMessage", {
          name: script.name || t("settings.project.scripts.removeFallbackName"),
        }),
        confirmLabel: t("settings.project.scripts.actions.remove"),
        cancelLabel: t("settings.project.actions.cancel"),
        destructive: true,
      });
      if (!ok) return;
      updateDraft((d) => ({
        ...d,
        scripts: d.scripts.filter((entry) => entry.id !== script.id),
      }));
    },
    [t, updateDraft],
  );

  const handleEditScript = useCallback((script: ProjectScriptDraft) => {
    setEditingScriptId(script.id);
  }, []);

  const handleAddScript = useCallback(() => {
    const id = `script-draft-new-${Date.now()}`;
    updateDraft((d) => ({
      ...d,
      scripts: [
        ...d.scripts,
        {
          id,
          name: "",
          commandText: "",
          commandOriginalKind: "missing" satisfies LifecycleOriginalKind,
          type: "",
          portText: "",
          rawEntry: {},
        },
      ],
    }));
    setEditingScriptId(id);
  }, [updateDraft]);

  const handleEditingDraftChange = useCallback(
    (next: ProjectScriptDraft) => {
      updateDraft((d) => ({
        ...d,
        scripts: d.scripts.map((entry) => (entry.id === next.id ? next : entry)),
      }));
    },
    [updateDraft],
  );

  const handleCancelEditing = useCallback(() => {
    if (!editingScriptId) {
      return;
    }
    updateDraft((d) => {
      const entry = d.scripts.find((row) => row.id === editingScriptId);
      if (!entry) return d;
      const isEmpty =
        entry.name.trim().length === 0 &&
        entry.commandText.trim().length === 0 &&
        entry.type.trim().length === 0 &&
        entry.portText.trim().length === 0;
      if (!isEmpty) return d;
      return { ...d, scripts: d.scripts.filter((row) => row.id !== editingScriptId) };
    });
    setEditingScriptId(null);
  }, [editingScriptId, updateDraft]);

  const handleSaveEditing = useCallback(() => {
    setEditingScriptId(null);
  }, []);

  const editingScript = draft.scripts.find((entry) => entry.id === editingScriptId);

  const hasInvalidScripts = useMemo(
    () => draft.scripts.some((script) => validateScript(script, t).hasErrors),
    [draft.scripts, t],
  );

  const scriptsTrailing = useMemo(
    () => (
      <SettingsIconButtons>
        <SettingsIconButton
          icon={Plus}
          label={t("settings.project.scripts.actions.add")}
          onPress={handleAddScript}
          testID="scripts-add-button"
        />
      </SettingsIconButtons>
    ),
    [handleAddScript, t],
  );

  const setupDocsLink = useMemo(
    () => ({
      href: WORKTREE_DOCS_URL,
      label: t("settings.project.worktree.docs"),
      tooltip: t("settings.project.worktree.docsTooltip"),
      testID: "worktree-setup-docs-link",
    }),
    [t],
  );
  const teardownDocsLink = useMemo(
    () => ({
      href: WORKTREE_DOCS_URL,
      label: t("settings.project.worktree.docs"),
      tooltip: t("settings.project.worktree.docsTooltip"),
      testID: "worktree-teardown-docs-link",
    }),
    [t],
  );

  const isStale = writeError?.code === "stale_project_config";
  const isWriteFailed = writeError?.code === "write_failed";
  const saveDisabled = isOffline || saveMutation.isPending || isStale || hasInvalidScripts;

  return (
    <View>
      <SettingsGroup
        title={t("settings.project.worktree.title")}
        info={t("settings.project.worktree.info")}
        testID="worktree-group"
      >
        <SettingsSection
          title={t("settings.project.worktree.setup")}
          testID="worktree-setup-section"
          link={setupDocsLink}
        >
          {hasUncommittedWorktreeSetupChanges ? (
            <Alert
              size="sm"
              variant="warning"
              title={t("settings.project.worktree.uncommittedTitle")}
              description={t("settings.project.worktree.uncommittedDescription")}
            />
          ) : null}
          <SettingsCard>
            <FormTextInput
              appearance="flush"
              multiline
              numberOfLines={4}
              resetKey={String(baseState.resetKey)}
              testID="worktree-setup-input"
              accessibilityLabel={t("settings.project.worktree.setupAccessibility")}
              initialValue={draft.setupText}
              onChangeText={handleSetupChange}
              placeholder="npm install"
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          title={t("settings.project.worktree.teardown")}
          testID="worktree-teardown-section"
          link={teardownDocsLink}
          flush
        >
          <SettingsCard>
            <FormTextInput
              appearance="flush"
              multiline
              numberOfLines={4}
              resetKey={String(baseState.resetKey)}
              testID="worktree-teardown-input"
              accessibilityLabel={t("settings.project.worktree.teardownAccessibility")}
              initialValue={draft.teardownText}
              onChangeText={handleTeardownChange}
              placeholder="docker compose down"
            />
          </SettingsCard>
        </SettingsSection>
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.project.scripts.title")}
        info={t("settings.project.scripts.info")}
        trailing={scriptsTrailing}
        testID="scripts-group"
      >
        <SettingsCard testID="scripts-list">
          {draft.scripts.length === 0 ? (
            <SettingsRow hint={t("settings.project.scripts.empty")} />
          ) : (
            draft.scripts.map((script) => (
              <ScriptRow
                key={script.id}
                script={script}
                onEdit={handleEditScript}
                onRemove={handleRemoveScript}
              />
            ))
          )}
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.project.metadata.title")}
        info={t("settings.project.metadata.info")}
        testID="metadata-group"
      >
        {METADATA_PROMPT_KEYS.map((key, index) => (
          <MetadataPromptSection
            key={key}
            promptKey={key}
            value={draft.metadataPrompts[key]}
            resetKey={String(baseState.resetKey)}
            onChange={handleMetadataPromptChange}
            flush={index === METADATA_PROMPT_KEYS.length - 1}
          />
        ))}
      </SettingsGroup>

      {isStale ? (
        <View style={styles.calloutWrap}>
          <Alert
            size="sm"
            testID="stale-callout"
            variant="error"
            title={t("settings.project.writeFailures.staleTitle")}
            description={t("settings.project.writeFailures.staleDescription")}
          >
            <Button
              testID="stale-callout-action-0"
              onPress={handleReload}
              disabled={isOffline}
              variant="outline"
            >
              {t("settings.project.actions.reload")}
            </Button>
          </Alert>
        </View>
      ) : null}

      {isWriteFailed ? (
        <View style={styles.calloutWrap}>
          <Alert
            size="sm"
            testID="write-failed-callout"
            variant="error"
            title={t("settings.project.writeFailures.failedTitle")}
            description={t("settings.project.writeFailures.failedDescription")}
          >
            <Button
              testID="write-failed-callout-action-0"
              onPress={handleSave}
              disabled={isOffline || saveMutation.isPending}
              variant="outline"
            >
              {t("settings.project.actions.tryAgain")}
            </Button>
            <Button
              testID="write-failed-callout-action-1"
              onPress={handleReload}
              disabled={isOffline}
              variant="outline"
            >
              {t("settings.project.actions.reload")}
            </Button>
          </Alert>
        </View>
      ) : null}

      <View style={styles.footer}>
        <Button
          testID="save-button"
          accessibilityLabel={t("settings.project.actions.save")}
          variant="default"
          disabled={saveDisabled}
          loading={saveMutation.isPending}
          onPress={handleSave}
        >
          {saveMutation.isPending
            ? t("settings.project.actions.saving")
            : t("settings.project.actions.save")}
        </Button>
      </View>

      {editingScript ? (
        <ScriptEditModal
          script={editingScript}
          onChange={handleEditingDraftChange}
          onCancel={handleCancelEditing}
          onSave={handleSaveEditing}
        />
      ) : null}
    </View>
  );
}

function ResolveSpinnerColor(): string {
  return styles.spinnerColor.color;
}

function ProjectTitleIcon({
  iconDataUri,
  projectName,
  projectViewKey,
}: {
  iconDataUri: string | null;
  projectName: string;
  projectViewKey: string;
}) {
  const initial = projectName.trim().charAt(0).toUpperCase() || "?";
  return (
    <ProjectIconView
      iconDataUri={iconDataUri}
      initial={initial}
      projectViewKey={projectViewKey}
      size={28}
      textStyle={styles.titleIconFallbackText}
    />
  );
}

interface MetadataPromptSectionProps {
  promptKey: MetadataPromptKey;
  value: string;
  resetKey: string;
  onChange: (key: MetadataPromptKey, text: string) => void;
  flush?: boolean;
}

function MetadataPromptSection({
  promptKey,
  value,
  resetKey,
  onChange,
  flush,
}: MetadataPromptSectionProps) {
  const { t } = useTranslation();
  const meta = METADATA_PROMPT_FIELDS[promptKey];
  const title = t(meta.titleKey);
  const handleChange = useCallback(
    (text: string) => onChange(promptKey, text),
    [onChange, promptKey],
  );
  return (
    <SettingsSection title={title} testID={meta.sectionTestID} flush={flush}>
      <SettingsCard>
        <FormTextInput
          appearance="flush"
          multiline
          numberOfLines={4}
          resetKey={resetKey}
          testID={meta.inputTestID}
          accessibilityLabel={title}
          initialValue={value}
          onChangeText={handleChange}
          placeholder={t(meta.placeholderKey)}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

interface ScriptRowProps {
  script: ProjectScriptDraft;
  onEdit: (script: ProjectScriptDraft) => void;
  onRemove: (script: ProjectScriptDraft) => void;
}

function ScriptRow({ script, onEdit, onRemove }: ScriptRowProps) {
  const { t } = useTranslation();
  const handleEdit = useCallback(() => onEdit(script), [onEdit, script]);
  const handleRemove = useCallback(() => onRemove(script), [onRemove, script]);

  return (
    <View style={styles.scriptRow} testID={`script-row-${script.id}`}>
      <Pressable style={styles.scriptRowMain} onPress={handleEdit}>
        <Text style={styles.scriptTitle} numberOfLines={1}>
          {script.name || t("settings.project.scripts.untitled")}
        </Text>
        <Text style={styles.scriptHint} numberOfLines={1}>
          {scriptHint(script, t)}
        </Text>
      </Pressable>
      <DropdownMenu>
        <DropdownMenuTrigger
          accessibilityLabel={t("settings.project.scripts.menuAccessibility")}
          testID={`script-row-menu-${script.id}`}
          style={styles.scriptKebab}
        >
          <MoreVertical size={ICON_SIZE} color={styles.chevronColor.color} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" minWidth={160}>
          <DropdownMenuItem testID={`script-action-${script.id}-edit`} onSelect={handleEdit}>
            {t("settings.project.scripts.actions.edit")}
          </DropdownMenuItem>
          <DropdownMenuItem
            testID={`script-action-${script.id}-remove`}
            destructive
            onSelect={handleRemove}
          >
            {t("settings.project.scripts.actions.remove")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

function scriptHint(script: ProjectScriptDraft, t: TFunction): string {
  const pieces: string[] = [];
  if (script.type) pieces.push(script.type);
  if (script.portText) pieces.push(t("settings.project.scripts.port", { port: script.portText }));
  if (script.commandText) pieces.push(script.commandText.split("\n")[0] ?? "");
  return pieces.join(" · ");
}

interface ScriptValidation {
  hasErrors: boolean;
  nameError: string | null;
  commandError: string | null;
}

function validateScript(script: ProjectScriptDraft, t: TFunction): ScriptValidation {
  const nameError =
    script.name.trim().length === 0 ? t("settings.project.scripts.nameRequired") : null;
  const commandError =
    script.commandText.trim().length === 0 ? t("settings.project.scripts.commandRequired") : null;
  return {
    hasErrors: Boolean(nameError || commandError),
    nameError,
    commandError,
  };
}

interface ScriptEditModalProps {
  script: ProjectScriptDraft;
  onChange: (next: ProjectScriptDraft) => void;
  onCancel: () => void;
  onSave: () => void;
}

interface ScriptFieldsTouched {
  name: boolean;
  command: boolean;
}

const ALL_TOUCHED: ScriptFieldsTouched = { name: true, command: true };
const NONE_TOUCHED: ScriptFieldsTouched = { name: false, command: false };

function ScriptEditModal({ script, onChange, onCancel, onSave }: ScriptEditModalProps) {
  const { t } = useTranslation();
  const [touched, setTouched] = useState<ScriptFieldsTouched>(NONE_TOUCHED);

  useEffect(() => {
    setTouched(NONE_TOUCHED);
  }, [script.id]);

  const markTouched = useCallback((field: keyof ScriptFieldsTouched) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  }, []);

  const handleNameChange = useCallback(
    (text: string) => onChange({ ...script, name: text }),
    [onChange, script],
  );
  const handleCommandChange = useCallback(
    (text: string) => onChange({ ...script, commandText: text }),
    [onChange, script],
  );
  const handleServiceToggle = useCallback(
    (next: boolean) => onChange({ ...script, type: next ? SCRIPT_SERVICE_TYPE : "" }),
    [onChange, script],
  );

  const handleNameBlur = useCallback(() => markTouched("name"), [markTouched]);
  const handleCommandBlur = useCallback(() => markTouched("command"), [markTouched]);

  const validation = validateScript(script, t);

  const handleSavePress = useCallback(() => {
    if (validation.hasErrors) {
      setTouched(ALL_TOUCHED);
      return;
    }
    onSave();
  }, [validation.hasErrors, onSave]);

  const showNameError = touched.name && validation.nameError;
  const showCommandError = touched.command && validation.commandError;
  const isService = script.type === SCRIPT_SERVICE_TYPE;
  const sheetHeader = useMemo<SheetHeader>(
    () => ({
      title: script.name
        ? t("settings.project.scripts.editScript", { name: script.name })
        : t("settings.project.scripts.newScript"),
    }),
    [script.name, t],
  );

  return (
    <AdaptiveModalSheet
      visible
      header={sheetHeader}
      onClose={onCancel}
      testID="script-edit-modal"
      desktopMaxWidth={560}
    >
      <Field
        label={t("settings.project.scripts.name")}
        error={showNameError ? validation.nameError : null}
        errorTestID="script-edit-name-error"
      >
        <FormTextInput
          testID="script-edit-name"
          accessibilityLabel={t("settings.project.scripts.nameAccessibility")}
          initialValue={script.name}
          onChangeText={handleNameChange}
          onBlur={handleNameBlur}
          placeholder="dev"
          invalid={Boolean(showNameError)}
        />
      </Field>
      <Field
        label={t("settings.project.scripts.command")}
        error={showCommandError ? validation.commandError : null}
        errorTestID="script-edit-command-error"
      >
        <FormTextInput
          testID="script-edit-command"
          accessibilityLabel={t("settings.project.scripts.commandAccessibility")}
          multiline
          numberOfLines={4}
          monospace
          initialValue={script.commandText}
          onChangeText={handleCommandChange}
          onBlur={handleCommandBlur}
          placeholder="npm run dev"
          invalid={Boolean(showCommandError)}
        />
      </Field>
      <View style={styles.modalSection}>
        <View style={styles.serviceToggleRow}>
          <View style={styles.serviceToggleText}>
            <Text style={styles.serviceToggleLabel}>
              {t("settings.project.scripts.runAsService")}
            </Text>
            <Text style={styles.modalHint}>{t("settings.project.scripts.serviceHint")}</Text>
          </View>
          <Switch
            value={isService}
            onValueChange={handleServiceToggle}
            accessibilityLabel={t("settings.project.scripts.runAsService")}
            testID="script-edit-service-toggle"
          />
        </View>
      </View>
      <View style={styles.modalFooter}>
        <Button onPress={onCancel} variant="ghost" testID="script-edit-cancel">
          {t("settings.project.actions.cancel")}
        </Button>
        <Button onPress={handleSavePress} variant="default" testID="script-edit-save">
          {t("settings.project.actions.save")}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  sourceDirectoryActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  noTargetContainer: {
    padding: theme.spacing[4],
    alignItems: "flex-start",
    gap: theme.spacing[3],
  },
  noTargetText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  titleIconFallbackText: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  errorBlock: {
    marginTop: theme.spacing[2],
    marginBottom: theme.spacing[6],
  },
  scriptRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
  },
  scriptRowMain: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  scriptTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  scriptHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  scriptKebab: {
    padding: theme.spacing[1],
  },
  calloutWrap: {
    marginTop: theme.spacing[3],
  },
  footer: {
    marginTop: theme.spacing[4],
    marginBottom: theme.spacing[8],
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  modalSection: {
    gap: theme.spacing[2],
  },
  modalFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    marginTop: theme.spacing[2],
  },
  serviceToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  serviceToggleText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  serviceToggleLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  modalHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  chevronColor: {
    color: theme.colors.foregroundMuted,
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
