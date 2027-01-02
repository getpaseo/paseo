import { useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import ArchiveRestore from "lucide-react-native/icons/archive-restore";
import ArrowLeftToLine from "lucide-react-native/icons/arrow-left-to-line";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Settings from "lucide-react-native/icons/settings";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useArchivedWorkspace } from "@/archived-workspaces";
import { ArchivedGlyph } from "@/components/archived-mark";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/loading-state";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { HostRefusalEmptyState } from "@/hosts/host-refusal-alert";
import { formatConnectionStatus } from "@/utils/daemons";
import { useNativeSplashHold } from "@/native-splash";
import {
  loadingSwitchContent,
  useSwitchDestination,
  useSwitchDestinationReport,
  type FirstContent,
} from "@/mobile-panels/switch-cover";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import {
  showsEnterToUnarchiveHint,
  useEnterToUnarchive,
} from "@/screens/workspace/use-enter-to-unarchive";
import type {
  GatedWorkspaceRouteState,
  WorkspaceLoadingSource,
  WorkspaceRouteState,
} from "@/screens/workspace/workspace-route-state";

const ARCHIVED_GLYPH_SIZE = 40;
const ARCHIVED_GLYPH_STROKE = 1.25;
const ENTER_HINT = showsEnterToUnarchiveHint ? <Shortcut keys={["Enter"]} /> : undefined;

export interface WorkspaceRouteStateActions {
  onRetryHost: () => void;
  onManageHost: () => void;
  onDismissMissingWorkspace: () => void;
  onUnarchiveWorkspace: () => void;
  onRetryRecoveryInspection: () => void;
}

export function renderWorkspaceRouteGate(input: {
  serverId: string;
  state: GatedWorkspaceRouteState;
  isRouteFocused: boolean;
  actions: WorkspaceRouteStateActions;
}): ReactElement {
  switch (input.state.kind) {
    case "loading":
      return <WorkspaceLoading waitingFor={input.state.waitingFor} />;
    case "missing":
      return (
        <WorkspaceEmptyState
          titleKey="workspace.route.recovery.unavailableTitle"
          hostName={input.state.hostName}
          onDismiss={input.actions.onDismissMissingWorkspace}
        />
      );
    case "archived":
      return (
        <ArchivedWorkspaceScreen
          serverId={input.serverId}
          state={input.state}
          isRouteFocused={input.isRouteFocused}
          onUnarchive={input.actions.onUnarchiveWorkspace}
        />
      );
    case "needsHostUpgrade":
      return (
        <WorkspaceEmptyState
          titleKey="workspace.route.needsHostUpgrade"
          hostName={input.state.hostName}
          onDismiss={input.actions.onDismissMissingWorkspace}
        />
      );
    case "unreachable":
      return (
        <WorkspaceUnreachable
          serverId={input.serverId}
          state={input.state}
          onRetry={input.actions.onRetryHost}
          onManageHost={input.actions.onManageHost}
        />
      );
    case "recoveryUnavailable":
      return (
        <WorkspaceEmptyState
          titleKey="workspace.route.recovery.unavailableTitle"
          description={input.state.message}
          onDismiss={input.actions.onDismissMissingWorkspace}
        />
      );
    case "recoveryInspectionFailed":
      return (
        <WorkspaceRecoveryInspectionFailed
          state={input.state}
          onRetry={input.actions.onRetryRecoveryInspection}
          onDismiss={input.actions.onDismissMissingWorkspace}
        />
      );
  }
}

function getWorkspaceHostStateTitle(
  state: Extract<WorkspaceRouteState, { kind: "unreachable" }>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (state.connectionStatus === "offline") {
    return t("workspace.route.hostOffline", { hostName: state.hostName });
  }
  return t("workspace.route.cannotReachHost", { hostName: state.hostName });
}

export function resolveWorkspaceLoadingSwitchContent(
  waitingFor: WorkspaceLoadingSource,
): FirstContent {
  return loadingSwitchContent(waitingFor === "cache" ? "cache" : "host");
}

/**
 * The one loading state of a workspace, from the route waiting for its workspace to the content
 * waiting for its tabs. The launch splash stays up while the cache can still deliver; after that
 * the minimal spinner stays centered without text shifting it.
 */
export function WorkspaceLoading({ waitingFor }: { waitingFor: WorkspaceLoadingSource }) {
  const { t } = useTranslation();
  const switchDestination = useSwitchDestination();
  useNativeSplashHold(waitingFor === "cache");
  useSwitchDestinationReport(switchDestination, resolveWorkspaceLoadingSwitchContent(waitingFor));
  if (waitingFor === "cache") {
    return <LoadingState testID="workspace-loading" />;
  }
  return (
    <LoadingState
      testID="workspace-loading"
      accessibilityLabel={
        waitingFor === "connection" ? t("workspace.route.connecting") : t("workspace.route.loading")
      }
    />
  );
}

/**
 * When the host archived it, or null while unknown. The host stops listing it as archived partway
 * through an unarchive, while this screen is still up, so the last answer is kept.
 */
function useArchivedAt(ref: { serverId: string; workspaceId: string }): Date | null {
  const found = useArchivedWorkspace(ref).workspace?.archivedAt ?? null;
  const [archivedAt, setArchivedAt] = useState(found);
  if (found && found.getTime() !== archivedAt?.getTime()) setArchivedAt(found);
  return archivedAt;
}

function ArchivedWorkspaceScreen({
  serverId,
  state,
  isRouteFocused,
  onUnarchive,
}: {
  serverId: string;
  state: Extract<WorkspaceRouteState, { kind: "archived" }>;
  isRouteFocused: boolean;
  onUnarchive: () => void;
}) {
  const { t } = useTranslation();
  const { phase, error, recovery } = state.recovery;
  const unarchiving = phase === "unarchiving";
  const archivedAgo = useTimeAgo(useArchivedAt({ serverId, workspaceId: recovery.workspaceId }));
  // The host recreates the worktree, which is the one case where the branch is news.
  const branch = recovery.action === "restore" ? recovery.branch : null;
  const settingsOnTop = useSettingsCoversWorkspace();
  useEnterToUnarchive({
    active: isRouteFocused && !settingsOnTop && !unarchiving,
    onUnarchive,
  });

  let actionLabel = t("workspace.route.recovery.unarchiveAction");
  if (phase === "failed") actionLabel = t("common.actions.retry");
  if (unarchiving) actionLabel = t("workspace.route.recovery.unarchivingAction");

  return (
    <View style={styles.archivedState}>
      <ArchivedGlyph size={ARCHIVED_GLYPH_SIZE} strokeWidth={ARCHIVED_GLYPH_STROKE} />
      <View style={styles.textStack}>
        <Text style={styles.archivedName} numberOfLines={3} testID="workspace-archived-name">
          {recovery.workspaceName}
        </Text>
        <Text style={styles.description} testID="workspace-archived-time">
          {archivedAgo
            ? t("workspace.route.recovery.archivedAgo", { time: archivedAgo })
            : t("workspace.route.recovery.archived")}
        </Text>
        {branch ? (
          <View style={styles.fact} testID="workspace-archived-branch">
            <Text style={styles.factLabel}>{t("workspace.route.recovery.branch")}</Text>
            <Text style={styles.factValue} numberOfLines={1} ellipsizeMode="middle">
              {branch}
            </Text>
          </View>
        ) : null}
        {error ? (
          <Text style={styles.error} testID="workspace-recovery-error">
            {error}
          </Text>
        ) : null}
      </View>
      <Button
        variant="default"
        leftIcon={ArchiveRestore}
        trailing={ENTER_HINT}
        loading={unarchiving}
        onPress={onUnarchive}
        testID="workspace-recovery-action"
      >
        {actionLabel}
      </Button>
    </View>
  );
}

function WorkspaceRecoveryInspectionFailed({
  state,
  onRetry,
  onDismiss,
}: {
  state: Extract<WorkspaceRouteState, { kind: "recoveryInspectionFailed" }>;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.emptyState}>
      <View style={styles.textStack}>
        <Text style={styles.title}>{t("workspace.route.recovery.checkFailedTitle")}</Text>
        <Text style={styles.error}>{state.error}</Text>
      </View>
      <View style={styles.actions}>
        <Button variant="default" leftIcon={RotateCw} onPress={onRetry}>
          {t("common.actions.retry")}
        </Button>
        <Button variant="outline" leftIcon={ArrowLeftToLine} onPress={onDismiss}>
          {t("common.actions.back")}
        </Button>
      </View>
    </View>
  );
}

function WorkspaceUnreachable({
  serverId,
  state,
  onRetry,
  onManageHost,
}: {
  serverId: string;
  state: Extract<WorkspaceRouteState, { kind: "unreachable" }>;
  onRetry: () => void;
  onManageHost: () => void;
}) {
  const { t } = useTranslation();

  if (state.helloRejection) {
    return (
      <HostRefusalEmptyState
        serverId={serverId}
        hostName={state.hostName}
        rejection={state.helloRejection}
        onManageHost={onManageHost}
        testID="workspace-unreachable-refusal"
        testIDPrefix="workspace-refusal"
      />
    );
  }

  return (
    <View style={styles.emptyState}>
      <View style={styles.textStack}>
        <Text style={styles.title}>{getWorkspaceHostStateTitle(state, t)}</Text>
        <Text style={styles.description}>
          {t("workspace.route.hostStatus", {
            status: formatConnectionStatus(state.connectionStatus),
          })}
        </Text>
        {state.lastError ? (
          <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
            <TooltipTrigger asChild>
              <Text style={styles.error} numberOfLines={3}>
                {state.lastError}
              </Text>
            </TooltipTrigger>
            <TooltipContent side="top" align="center" offset={8}>
              <Text style={styles.errorTooltip}>{state.lastError}</Text>
            </TooltipContent>
          </Tooltip>
        ) : null}
      </View>
      <View style={styles.actions}>
        <Button variant="default" leftIcon={RotateCw} onPress={onRetry}>
          {t("common.actions.retry")}
        </Button>
        <Button variant="outline" leftIcon={Settings} onPress={onManageHost}>
          {t("workspace.route.manageHost")}
        </Button>
      </View>
    </View>
  );
}

function WorkspaceEmptyState({
  titleKey,
  hostName,
  description,
  onDismiss,
}: {
  titleKey: "workspace.route.needsHostUpgrade" | "workspace.route.recovery.unavailableTitle";
  hostName?: string;
  description?: string;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.emptyState}>
      <View style={styles.textStack}>
        <Text style={styles.title}>{t(titleKey)}</Text>
        <Text style={styles.description}>{description ?? hostName}</Text>
      </View>
      <View style={styles.actions}>
        <Button variant="default" leftIcon={ArrowLeftToLine} onPress={onDismiss}>
          {t("common.actions.back")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
  },
  archivedState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[8],
    paddingHorizontal: theme.spacing[6],
  },
  archivedName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
  },
  fact: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: theme.spacing[2],
    maxWidth: "100%",
    marginTop: theme.spacing[2],
  },
  factLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  factValue: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  textStack: {
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: 520,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    textAlign: "center",
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  error: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
    textAlign: "center",
  },
  errorTooltip: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.base,
    maxWidth: 420,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
}));
