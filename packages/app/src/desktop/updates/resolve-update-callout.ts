import type { DesktopAppUpdateStatus } from "@/desktop/updates/use-desktop-app-updater";
import type { DesktopAppUpdateDownloadProgress } from "@/desktop/updates/desktop-updates";
import { i18n } from "@/i18n/i18next";

export type UpdateCalloutBody =
  | { kind: "available"; versionLabel: string | null; readyToInstall?: boolean }
  | { kind: "waiting"; versionLabel: string | null; activeAgentCount: number | null }
  | { kind: "downloading"; versionLabel: string | null; percent: number }
  | { kind: "installing" }
  | { kind: "error"; message: string };

export type UpdateCalloutActionRole = "changelog" | "install" | "retry" | "cancel" | "schedule";

export interface UpdateCalloutActionDescriptor {
  role: UpdateCalloutActionRole;
  label: string;
  variant?: "primary" | "secondary";
  disabled?: boolean;
}

export interface UpdateCalloutDescriptor {
  id: "desktop-update";
  dismissalKey: string;
  dismissible?: boolean;
  priority: number;
  title: string;
  body: UpdateCalloutBody;
  showGiftIcon: boolean;
  variant: "default" | "error";
  actions: UpdateCalloutActionDescriptor[];
  testID: "update-callout";
}

export interface ResolveUpdateCalloutInput {
  isDesktopApp: boolean;
  status: DesktopAppUpdateStatus;
  isInstalling: boolean;
  isWaitingForAgents?: boolean;
  activeAgentCount?: number | null;
  availableUpdate: { latestVersion?: string | null; readyToInstall?: boolean } | null;
  downloadProgress?: DesktopAppUpdateDownloadProgress | null;
  errorMessage: string | null;
}

function formatVersionLabel(latestVersion: string | null | undefined): string | null {
  if (!latestVersion) return null;
  return `v${latestVersion.replace(/^v/i, "")}`;
}

function resolveCalloutPresentation(input: {
  isError: boolean;
  isInstalling: boolean;
  isWaitingForAgents: boolean;
  activeAgentCount: number | null;
  readyToInstall: boolean;
  latestVersion: string | null;
  downloadProgress: DesktopAppUpdateDownloadProgress | null | undefined;
  errorMessage: string | null;
}): { title: string; body: UpdateCalloutBody } {
  if (input.isInstalling && input.downloadProgress != null) {
    return {
      title: i18n.t("desktop.updates.callout.downloadingTitle"),
      body: {
        kind: "downloading",
        versionLabel: formatVersionLabel(input.latestVersion),
        percent: Math.round(input.downloadProgress.percent),
      },
    };
  }
  if (input.isInstalling) {
    return {
      title: i18n.t("desktop.updates.callout.installingTitle"),
      body: { kind: "installing" },
    };
  }
  if (input.isError) {
    return {
      title: i18n.t("desktop.updates.callout.failedTitle"),
      body: {
        kind: "error",
        message: input.errorMessage ?? i18n.t("desktop.updates.callout.genericError"),
      },
    };
  }
  const versionLabel = formatVersionLabel(input.latestVersion);
  if (input.isWaitingForAgents) {
    return {
      title: i18n.t("desktop.updates.callout.waitingTitle"),
      body: { kind: "waiting", versionLabel, activeAgentCount: input.activeAgentCount },
    };
  }
  return {
    title: i18n.t("desktop.updates.callout.availableTitle"),
    body: input.readyToInstall
      ? { kind: "available", versionLabel }
      : { kind: "available", versionLabel, readyToInstall: false },
  };
}

function resolveInstallActionLabel(input: {
  isDownloading: boolean;
  isInstalling: boolean;
  readyToInstall: boolean;
}): string {
  if (input.isDownloading) return i18n.t("desktop.updates.callout.downloadingAction");
  if (input.isInstalling) return i18n.t("desktop.updates.callout.installingAction");
  if (input.readyToInstall) return i18n.t("desktop.updates.callout.installAndRestart");
  return i18n.t("desktop.updates.callout.downloadAndRestart");
}

function resolveCalloutActions(input: {
  isWaitingForAgents: boolean;
  isError: boolean;
  isDownloading: boolean;
  isInstalling: boolean;
  readyToInstall: boolean;
  activeAgentCount: number | null;
}): UpdateCalloutActionDescriptor[] {
  if (input.isWaitingForAgents) {
    return [
      { role: "cancel", label: i18n.t("desktop.updates.callout.cancelScheduled") },
      {
        role: "install",
        label: i18n.t("desktop.updates.callout.installNow"),
        variant: "primary",
        disabled: false,
      },
    ];
  }

  if (input.isError) {
    return [
      { role: "changelog", label: i18n.t("desktop.updates.callout.whatsNew") },
      { role: "retry", label: i18n.t("common.actions.retry"), variant: "primary" },
    ];
  }

  const canScheduleIdle =
    !input.isInstalling && input.readyToInstall && (input.activeAgentCount ?? 0) > 0;
  const secondaryAction: UpdateCalloutActionDescriptor = canScheduleIdle
    ? { role: "schedule", label: i18n.t("settings.about.updates.updateWhenIdle") }
    : { role: "changelog", label: i18n.t("desktop.updates.callout.whatsNew") };

  return [
    secondaryAction,
    {
      role: "install",
      label: resolveInstallActionLabel({
        isDownloading: input.isDownloading,
        isInstalling: input.isInstalling,
        readyToInstall: input.readyToInstall,
      }),
      variant: "primary",
      disabled: input.isInstalling,
    },
  ];
}

export function resolveUpdateCalloutDescriptor(
  input: ResolveUpdateCalloutInput,
): UpdateCalloutDescriptor | null {
  if (!input.isDesktopApp) return null;
  if (input.status !== "available" && input.status !== "installing" && input.status !== "error") {
    return null;
  }

  const isError = input.status === "error";
  const isInstalling = input.isInstalling;
  const isDownloading = isInstalling && input.downloadProgress != null;
  const isAvailable = !isInstalling && !isError;
  const readyToInstall = input.availableUpdate?.readyToInstall !== false;
  const isWaitingForAgents = isAvailable && readyToInstall && input.isWaitingForAgents === true;
  const activeAgentCount = input.activeAgentCount ?? null;

  const latestVersion =
    input.availableUpdate?.latestVersion ?? input.downloadProgress?.version ?? null;
  const dismissalStatus = isWaitingForAgents ? "waiting" : input.status;
  const dismissalKey = `desktop-update:${dismissalStatus}:${latestVersion ?? "unknown"}`;

  const { title, body } = resolveCalloutPresentation({
    isError,
    isInstalling,
    isWaitingForAgents,
    activeAgentCount,
    readyToInstall,
    latestVersion,
    downloadProgress: input.downloadProgress,
    errorMessage: input.errorMessage,
  });

  const actions = resolveCalloutActions({
    isWaitingForAgents,
    isError,
    isDownloading,
    isInstalling,
    readyToInstall,
    activeAgentCount,
  });

  return {
    id: "desktop-update",
    dismissalKey,
    ...(isWaitingForAgents ? { dismissible: false } : {}),
    priority: 200,
    title,
    body,
    showGiftIcon: isAvailable,
    variant: isError ? "error" : "default",
    actions,
    testID: "update-callout",
  };
}
