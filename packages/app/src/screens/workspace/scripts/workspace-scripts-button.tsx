import { useCallback, useMemo, type ReactElement } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFetchQuery } from "@/data/query";
import { getIsElectron } from "@/constants/platform";
import { readHostBrowserRouting } from "@/desktop/browser/proxy";
import { invokeWorkspacePortForward } from "@/desktop/workspace-port-forward";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { useToast } from "@/contexts/toast-context";
import type { GestureResponderEvent } from "react-native";
import { Pressable, Text, View } from "react-native";
import ArrowLeftRight from "lucide-react-native/icons/arrow-left-right";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
import Eye from "lucide-react-native/icons/eye";
import Play from "lucide-react-native/icons/play";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Square from "lucide-react-native/icons/square";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  type MenuPageDefinition,
  useDropdownMenuClose,
  useDropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MENU_ITEM_HEIGHT } from "@/components/ui/menu/menu-geometry";
import { openExternalUrl } from "@/utils/open-external-url";
import { openServiceUrl } from "@/utils/open-service-url";
import { stripUrlProtocol, type WorkspaceScriptLinkTarget } from "@/utils/workspace-script-links";
import type { Theme } from "@/styles/theme";
import { HEADER_CONTROL_HEIGHT } from "@/components/ui/control-geometry";
import { extraMutedIconColorMapping } from "@/components/ui/icon-color";
import { ExitCodeBadge, ScriptIcon } from "./script-marks";
import { scriptToneColorMapping } from "./script-status";
import { TunnelProvidersPage } from "./tunnel-picker-page";
import type { WorkspaceScriptActions } from "./use-workspace-script-actions";

type RowActionIcon = "copy" | "external" | "open" | "restart" | "start" | "stop" | "terminal";

interface WorkspaceScriptsButtonProps {
  actions: WorkspaceScriptActions;
  scripts: WorkspaceDescriptor["scripts"];
  liveTerminalIds?: readonly string[];
  onViewTerminal?: (terminalId: string) => void;
  onOpenUrlInBrowserTab?: (url: string) => void;
  hideLabels?: boolean;
}

const ThemedForward = withUnistyles(ArrowLeftRight);
const ThemedPlay = withUnistyles(Play);
const ThemedSquareTerminal = withUnistyles(SquareTerminal);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedEye = withUnistyles(Eye);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedCopy = withUnistyles(Copy);
const ThemedRotateCw = withUnistyles(RotateCw);
const ThemedSquare = withUnistyles(Square);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const mutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const playFillTransparent = { fill: "transparent" };

function tunnelPageId(scriptName: string): string {
  return `workspace-scripts-tunnel/${scriptName}`;
}

interface ScriptRowActionButtonProps {
  accessibilityLabel: string;
  disabled?: boolean;
  icon: RowActionIcon;
  onPress: () => void;
  testID: string;
  tooltipLabel: string;
}

function RowActionIconElement({
  hovered,
  icon,
}: {
  hovered?: boolean;
  icon: RowActionIcon;
}): ReactElement {
  const colorMapping = hovered ? foregroundColorMapping : mutedColorMapping;
  switch (icon) {
    case "copy":
      return <ThemedCopy size={11} uniProps={colorMapping} />;
    case "external":
      return <ThemedExternalLink size={11} uniProps={colorMapping} />;
    case "open":
      return <ThemedEye size={12} uniProps={colorMapping} />;
    case "restart":
      return <ThemedRotateCw size={11} uniProps={colorMapping} />;
    case "start":
      return <ThemedPlay size={11} uniProps={colorMapping} {...playFillTransparent} />;
    case "stop":
      return <ThemedSquare size={11} uniProps={colorMapping} />;
    case "terminal":
      return <ThemedSquareTerminal size={12} uniProps={colorMapping} />;
  }
}

function ScriptRowActionButton({
  accessibilityLabel,
  disabled,
  icon,
  onPress,
  testID,
  tooltipLabel,
}: ScriptRowActionButtonProps): ReactElement {
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onPress();
    },
    [onPress],
  );

  const renderChildren = useCallback(
    ({ hovered }: { hovered?: boolean }) => <RowActionIconElement hovered={hovered} icon={icon} />,
    [icon],
  );

  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild triggerRefProp="ref">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          testID={testID}
          hitSlop={6}
          disabled={disabled}
          onPress={handlePress}
          style={styles.iconActionButton}
        >
          {renderChildren}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent testID={`${testID}-tooltip`} side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{tooltipLabel}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function ServiceLocalLinkRow({
  target,
  scriptName,
  onCopy,
}: {
  target: WorkspaceScriptLinkTarget;
  scriptName: string;
  onCopy: (target: WorkspaceScriptLinkTarget) => void;
}): ReactElement {
  const { t } = useTranslation();
  const closeMenu = useDropdownMenuClose();

  const handleCopy = useCallback(() => {
    closeMenu();
    onCopy(target);
  }, [target, onCopy, closeMenu]);

  return (
    <View style={styles.hostRow}>
      <View style={styles.routeDisplay}>
        <View style={styles.leadingSlot} />
        <Text style={styles.hostLabel} numberOfLines={1}>
          {target.label}
        </Text>
      </View>
      <ScriptRowActionButton
        accessibilityLabel={t("workspace.scripts.accessibility.copyUrl", { scriptName })}
        testID={`workspace-scripts-copy-${scriptName}`}
        icon="copy"
        onPress={handleCopy}
        tooltipLabel={t("workspace.scripts.actions.copyUrl")}
      />
    </View>
  );
}

function ServiceForwardControls({
  target,
}: {
  target: Parameters<typeof invokeWorkspacePortForward>[1];
}): ReactElement {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useQueryClient();
  const key = ["workspace-port-forward", target] as const;
  const current = useFetchQuery({
    queryKey: key,
    queryFn: async () => {
      try {
        return await invokeWorkspacePortForward("get", target);
      } catch (error) {
        console.warn("Could not read workspace forward status", error);
        throw error;
      }
    },
    dataShape: "value",
    staleTimeMs: 0,
    refetchInterval: (query) => (query.state.status === "error" ? false : 2000),
    retry: false,
  });
  const {
    mutate,
    error: mutationError,
    variables: lastAction,
    isPending,
  } = useMutation({
    mutationFn: (action: "start" | "stop") => invokeWorkspacePortForward(action, target),
    onSuccess: (port) => client.setQueryData(key, port),
    onError: (error, action) => console.warn("Could not change workspace forward", action, error),
  });
  const address = current.data ? `127.0.0.1:${current.data}` : null;
  const label = t(
    address
      ? "workspace.scripts.actions.stopForwarding"
      : "workspace.scripts.actions.forwardLocally",
  );
  const actionErrorLabel =
    lastAction === "stop"
      ? "workspace.scripts.states.forwardStopFailed"
      : "workspace.scripts.states.forwardStartFailed";
  const toggle = useCallback(() => mutate(address ? "stop" : "start"), [address, mutate]);
  const copy = useCallback(() => {
    if (address)
      void copyToClipboard(address)
        .then(() => toast.copied(address))
        .catch((error) => {
          console.warn("Could not copy workspace forward address", error);
          toast.show(t("workspace.scripts.states.forwardCopyFailed"), { variant: "error" });
        });
  }, [address, t, toast]);
  return (
    <View style={styles.hostList}>
      <Pressable
        style={styles.hostRow}
        accessibilityRole="button"
        disabled={current.isPending || isPending}
        onPress={toggle}
      >
        <ThemedForward size={14} uniProps={mutedColorMapping} />
        <Text style={styles.hostLabel}>{label}</Text>
      </Pressable>
      {address && (
        <Pressable
          style={styles.hostRow}
          accessibilityRole="button"
          accessibilityLabel={t("workspace.scripts.actions.copyForward", { address })}
          onPress={copy}
        >
          <ThemedCopy size={14} uniProps={mutedColorMapping} />
          <Text style={styles.hostLabel}>{address}</Text>
        </Pressable>
      )}
      {(mutationError || current.error) && (
        <Text accessibilityRole="alert" style={styles.hostLabel}>
          {t(mutationError ? actionErrorLabel : "workspace.scripts.states.forwardStatusFailed")}
        </Text>
      )}
    </View>
  );
}

/**
 * Text on a host sub-row whose full story does not fit on one line: the whole URL, the provider,
 * an error. The row keeps one short line; the rest is a hover or a press away.
 */
function HostRowText({
  label,
  detail,
  tone = "muted",
  testID,
}: {
  label: string;
  detail: readonly string[];
  tone?: "muted" | "active" | "danger";
  testID?: string;
}): ReactElement {
  const textStyle = useMemo(
    () => [
      styles.hostLabel,
      tone === "active" ? styles.hostLabelActive : null,
      tone === "danger" ? styles.hostLabelDanger : null,
    ],
    [tone],
  );
  // Touch has no hover, so a press opens the same detail.
  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile>
      <TooltipTrigger asChild>
        <Text style={textStyle} numberOfLines={1} testID={testID}>
          {label}
        </Text>
      </TooltipTrigger>
      <TooltipContent side="top" align="start" offset={8}>
        {detail.map((line) => (
          <Text key={line} style={styles.tooltipText}>
            {line}
          </Text>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * "Tunnel ›" under a service with no tunnel. It is an address the service could have, so it
 * sits on the host rail like `localhost:<port>` rather than on the service rail. The engine owns
 * the anchor and hover intent; the anchor spans the surface so the provider flyout clears it.
 */
function TunnelTriggerRow({ scriptName }: { scriptName: string }): ReactElement {
  const { t } = useTranslation();
  const { anchorRef, anchorProps, isOpen, open } = useDropdownMenuSubTrigger({
    id: tunnelPageId(scriptName),
  });
  const labelStyle = useMemo(
    () => (isOpen ? [styles.hostLabel, styles.hostLabelActive] : styles.hostLabel),
    [isOpen],
  );
  const accessibilityState = useMemo(() => ({ expanded: isOpen }), [isOpen]);
  return (
    <View ref={anchorRef} collapsable={false} {...anchorProps}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("workspace.scripts.accessibility.tunnel", { scriptName })}
        accessibilityState={accessibilityState}
        testID={`workspace-scripts-tunnel-${scriptName}`}
        onPress={open}
        style={styles.hostRow}
      >
        <View style={styles.routeDisplay}>
          <View style={styles.leadingSlot} />
          <Text style={labelStyle} numberOfLines={1}>
            {t("workspace.scripts.tunnel.title")}
          </Text>
        </View>
        <View style={styles.iconActionButton}>
          <ThemedChevronRight
            size={11}
            uniProps={isOpen ? foregroundColorMapping : mutedColorMapping}
          />
        </View>
      </Pressable>
    </View>
  );
}

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];
type WorkspaceScriptTunnel = NonNullable<WorkspaceScript["tunnel"]>;

/** The host rows a running service shows for its tunnel, one per tunnel state. */
function ServiceTunnelRows({
  script,
  actions,
}: {
  script: WorkspaceScript;
  actions: WorkspaceScriptActions;
}): ReactElement {
  const { tunnel } = script;
  if (!tunnel) {
    return actions.isOpeningTunnel(script.scriptName) ? (
      <TunnelStatusRow script={script} actions={actions} tunnel={null} />
    ) : (
      <TunnelTriggerRows
        scriptName={script.scriptName}
        openError={actions.getTunnelError(script.scriptName)}
      />
    );
  }
  if (tunnel.state === "ready" && tunnel.url) {
    return <TunnelReadyRow script={script} actions={actions} tunnel={tunnel} url={tunnel.url} />;
  }
  return <TunnelStatusRow script={script} actions={actions} tunnel={tunnel} />;
}

function TunnelTriggerRows({
  scriptName,
  openError,
}: {
  scriptName: string;
  openError: string | null;
}): ReactElement {
  return (
    <>
      <TunnelTriggerRow scriptName={scriptName} />
      {openError ? (
        <View style={styles.hostRow}>
          <View style={styles.routeDisplay}>
            <View style={styles.leadingSlot} />
            <HostRowText
              label={openError}
              detail={[openError]}
              tone="danger"
              testID={`workspace-scripts-tunnel-error-${scriptName}`}
            />
          </View>
        </View>
      ) : null}
    </>
  );
}

function TunnelStopButton({
  script,
  actions,
}: {
  script: WorkspaceScript;
  actions: WorkspaceScriptActions;
}): ReactElement {
  const { t } = useTranslation();
  const { closeTunnel } = actions;
  const { scriptName } = script;
  const handleStop = useCallback(() => {
    closeTunnel(script);
  }, [closeTunnel, script]);
  return (
    <ScriptRowActionButton
      accessibilityLabel={t("workspace.scripts.accessibility.stopTunnel", { scriptName })}
      testID={`workspace-scripts-tunnel-stop-${scriptName}`}
      disabled={actions.isClosingTunnel(scriptName)}
      icon="stop"
      onPress={handleStop}
      tooltipLabel={t("workspace.scripts.tunnel.stop")}
    />
  );
}

/** The tunnel's host on the host rail, with the full URL and provider behind its tooltip. */
function TunnelReadyRow({
  script,
  actions,
  tunnel,
  url,
}: {
  script: WorkspaceScript;
  actions: WorkspaceScriptActions;
  tunnel: WorkspaceScriptTunnel;
  url: string;
}): ReactElement {
  const { t } = useTranslation();
  const closeMenu = useDropdownMenuClose();
  const { scriptName } = script;
  const { copyUrl } = actions;
  const host = stripUrlProtocol(url);
  const providerLabel = actions.getTunnelProviderLabel(tunnel.providerId);
  const detail = useMemo(
    () => [
      url,
      tunnel.stability === "ephemeral"
        ? `${providerLabel} · ${t("workspace.scripts.tunnel.ephemeralNote")}`
        : providerLabel,
    ],
    [providerLabel, t, tunnel.stability, url],
  );

  const handleOpen = useCallback(() => {
    closeMenu();
    void openExternalUrl(url);
  }, [closeMenu, url]);

  const handleCopy = useCallback(() => {
    closeMenu();
    copyUrl({ url, label: host });
  }, [closeMenu, copyUrl, host, url]);

  return (
    <View style={styles.hostRow} testID={`workspace-scripts-tunnel-active-${scriptName}`}>
      <View style={styles.routeDisplay}>
        <View style={styles.leadingSlot} />
        <HostRowText label={host} detail={detail} tone="active" />
      </View>
      <ScriptRowActionButton
        accessibilityLabel={t("workspace.scripts.accessibility.openTunnelUrl", { scriptName })}
        testID={`workspace-scripts-tunnel-open-${scriptName}`}
        icon="external"
        onPress={handleOpen}
        tooltipLabel={t("workspace.scripts.tunnel.openUrl")}
      />
      <ScriptRowActionButton
        accessibilityLabel={t("workspace.scripts.accessibility.copyTunnelUrl", { scriptName })}
        testID={`workspace-scripts-tunnel-copy-${scriptName}`}
        icon="copy"
        onPress={handleCopy}
        tooltipLabel={t("workspace.scripts.tunnel.copyUrl")}
      />
      <TunnelStopButton script={script} actions={actions} />
    </View>
  );
}

/**
 * A tunnel on its way up or down: connecting, reconnecting, or failed. One short line on the
 * host rail, the provider and full error behind its tooltip. `tunnel` is null while the daemon
 * has not answered the open request yet, when there is nothing to stop.
 */
function TunnelStatusRow({
  script,
  actions,
  tunnel,
}: {
  script: WorkspaceScript;
  actions: WorkspaceScriptActions;
  tunnel: WorkspaceScriptTunnel | null;
}): ReactElement {
  const { t } = useTranslation();
  const providerLabel = tunnel ? actions.getTunnelProviderLabel(tunnel.providerId) : null;
  const failed = tunnel?.state === "error";
  const label = failed
    ? (tunnel.error ?? t("workspace.scripts.tunnel.errorFallback"))
    : t(
        tunnel?.state === "reconnecting"
          ? "workspace.scripts.tunnel.reconnecting"
          : "workspace.scripts.tunnel.connecting",
      );
  const detail = useMemo(
    () => (providerLabel ? [providerLabel, label] : [label]),
    [label, providerLabel],
  );

  return (
    <View style={styles.hostRow} testID={`workspace-scripts-tunnel-active-${script.scriptName}`}>
      <View style={styles.routeDisplay}>
        <View style={styles.leadingSlot} />
        <HostRowText label={label} detail={detail} tone={failed ? "danger" : "muted"} />
        {failed ? null : <ThemedLoadingSpinner size={10} uniProps={mutedColorMapping} />}
      </View>
      {tunnel ? <TunnelStopButton script={script} actions={actions} /> : null}
    </View>
  );
}

interface ScriptRowProps {
  script: WorkspaceScript;
  liveTerminalIdSet: Set<string>;
  actions: WorkspaceScriptActions;
  onViewTerminal?: (terminalId: string) => void;
  onOpenUrlInBrowserTab?: (url: string) => void;
}

function resolveForwardTarget(
  script: ScriptRowProps["script"],
  { serverId, workspaceId }: WorkspaceScriptActions,
) {
  if (
    !serverId ||
    !workspaceId ||
    script.type !== "service" ||
    script.lifecycle !== "running" ||
    !script.port ||
    !script.terminalId ||
    !getIsElectron()
  )
    return null;
  const routing = readHostBrowserRouting(serverId);
  if (routing.kind !== "remote" || routing.support !== "supported") return null;
  return { serverId, workspaceId, port: script.port, terminalId: script.terminalId };
}

function ScriptRow({
  script,
  liveTerminalIdSet,
  actions,
  onViewTerminal,
  onOpenUrlInBrowserTab,
}: ScriptRowProps): ReactElement {
  const { t } = useTranslation();
  const isRunning = script.lifecycle === "running";
  const exitCode = script.exitCode ?? null;
  const localLink = actions.resolveLocalLink(script);
  const liveTerminalId =
    script.terminalId && liveTerminalIdSet.has(script.terminalId) ? script.terminalId : null;
  const forwardTarget = resolveForwardTarget(script, actions);
  const showExitBadge = !isRunning && exitCode !== null;
  const showTunnelSection =
    actions.supportsTunnels && script.type === "service" && isRunning && script.port !== null;
  const { start, stop, restart } = actions;
  const closeMenu = useDropdownMenuClose();

  const handleOpenService = useCallback(() => {
    if (!localLink) return;
    closeMenu();
    void openServiceUrl(localLink.url, {
      openInApp: onOpenUrlInBrowserTab,
      serverId: actions.serverId,
    });
  }, [actions.serverId, localLink, closeMenu, onOpenUrlInBrowserTab]);

  const handleView = useCallback(() => {
    if (liveTerminalId) onViewTerminal?.(liveTerminalId);
  }, [liveTerminalId, onViewTerminal]);

  const handleRun = useCallback(() => {
    start(script.scriptName);
  }, [start, script.scriptName]);

  const handleStop = useCallback(() => {
    stop(script.scriptName);
  }, [stop, script.scriptName]);

  const handleRestart = useCallback(() => {
    restart(script.scriptName);
  }, [restart, script.scriptName]);

  const scriptNameStyle = useMemo(
    () => (isRunning ? [styles.scriptName, styles.scriptNameActive] : styles.scriptName),
    [isRunning],
  );

  const viewAction =
    isRunning && liveTerminalId ? (
      <ScriptRowActionButton
        accessibilityLabel={t("workspace.scripts.accessibility.viewTerminal", {
          scriptName: script.scriptName,
        })}
        testID={`workspace-scripts-view-${script.scriptName}`}
        icon="terminal"
        onPress={handleView}
        tooltipLabel={t("workspace.scripts.actions.view")}
      />
    ) : null;

  const openServiceAction = localLink ? (
    <ScriptRowActionButton
      accessibilityLabel={t("workspace.scripts.accessibility.openService", {
        scriptName: script.scriptName,
      })}
      testID={`workspace-scripts-open-${script.scriptName}`}
      icon="open"
      onPress={handleOpenService}
      tooltipLabel={t("workspace.scripts.actions.openService")}
    />
  ) : null;

  const lifecycleAction = isRunning ? (
    <ScriptRowActionButton
      accessibilityLabel={t("workspace.scripts.accessibility.stopScript", {
        scriptName: script.scriptName,
      })}
      testID={`workspace-scripts-stop-${script.scriptName}`}
      disabled={actions.isStopPending}
      icon="stop"
      onPress={handleStop}
      tooltipLabel={t("workspace.scripts.actions.stop")}
    />
  ) : (
    <ScriptRowActionButton
      accessibilityLabel={t("workspace.scripts.accessibility.runScript", {
        scriptName: script.scriptName,
      })}
      testID={`workspace-scripts-start-${script.scriptName}`}
      disabled={actions.isStartPending}
      icon="start"
      onPress={handleRun}
      tooltipLabel={t("workspace.scripts.actions.run")}
    />
  );

  return (
    <View
      testID={`workspace-scripts-item-${script.scriptName}`}
      accessibilityLabel={t("workspace.scripts.accessibility.script", {
        scriptName: script.scriptName,
      })}
    >
      <View style={styles.scriptHeader}>
        <ScriptIcon script={script} size={14} />
        <Text style={scriptNameStyle} numberOfLines={1}>
          {script.scriptName}
        </Text>
        {showExitBadge ? <ExitCodeBadge code={exitCode} /> : null}
        <View style={styles.spacer} />
        {openServiceAction}
        {viewAction}
        {isRunning ? (
          <ScriptRowActionButton
            accessibilityLabel={t("workspace.scripts.accessibility.restartScript", {
              scriptName: script.scriptName,
            })}
            testID={`workspace-scripts-restart-${script.scriptName}`}
            disabled={actions.isStopPending}
            icon="restart"
            onPress={handleRestart}
            tooltipLabel={t("workspace.scripts.actions.restart")}
          />
        ) : null}
        {lifecycleAction}
      </View>
      {localLink || showTunnelSection ? (
        <View style={styles.hostList}>
          {localLink ? (
            <ServiceLocalLinkRow
              target={localLink}
              scriptName={script.scriptName}
              onCopy={actions.copyUrl}
            />
          ) : null}
          {showTunnelSection ? <ServiceTunnelRows script={script} actions={actions} /> : null}
        </View>
      ) : null}
      {forwardTarget ? <ServiceForwardControls target={forwardTarget} /> : null}
    </View>
  );
}

export function WorkspaceScriptsButton({
  actions,
  scripts,
  liveTerminalIds = [],
  onViewTerminal,
  onOpenUrlInBrowserTab,
  hideLabels,
}: WorkspaceScriptsButtonProps): ReactElement | null {
  const { t } = useTranslation();
  const liveTerminalIdSet = useMemo(() => new Set(liveTerminalIds), [liveTerminalIds]);

  const triggerStyle = useCallback(
    ({ hovered, pressed, open }: { hovered: boolean; pressed: boolean; open: boolean }) => [
      styles.splitButtonPrimary,
      (hovered || pressed || open) && styles.splitButtonPrimaryHovered,
    ],
    [],
  );

  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (open && actions.supportsTunnels) {
        actions.loadTunnelProviders();
      }
    },
    [actions],
  );

  const tunnelPages = useMemo<MenuPageDefinition[]>(() => {
    if (!actions.supportsTunnels) return [];
    return scripts
      .filter(
        (script) =>
          script.type === "service" &&
          script.lifecycle === "running" &&
          script.port !== null &&
          !script.tunnel &&
          !actions.isOpeningTunnel(script.scriptName),
      )
      .map((script) => ({
        id: tunnelPageId(script.scriptName),
        title: t("workspace.scripts.tunnel.title"),
        content: <TunnelProvidersPage script={script} actions={actions} />,
      }));
  }, [actions, scripts, t]);

  if (scripts.length === 0) {
    return null;
  }

  // The trigger only says whether anything runs; health is for the rows inside.
  const hasAnyRunning = scripts.some((s) => s.lifecycle === "running");
  const triggerPlayMapping = scriptToneColorMapping(hasAnyRunning ? "running" : "idle");

  return (
    <View style={styles.row}>
      <View style={styles.splitButton}>
        <DropdownMenu onOpenChange={handleOpenChange}>
          <DropdownMenuTrigger
            testID="workspace-scripts-button"
            style={triggerStyle}
            accessibilityRole="button"
            accessibilityLabel={t("workspace.scripts.accessibility.trigger")}
          >
            <View style={styles.splitButtonContent}>
              <ThemedPlay size={14} uniProps={triggerPlayMapping} {...playFillTransparent} />
              {!hideLabels && (
                <Text style={styles.splitButtonText}>{t("workspace.scripts.title")}</Text>
              )}
              <ThemedChevronDown size={16} uniProps={extraMutedIconColorMapping} />
            </View>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            minWidth={220}
            maxWidth={300}
            pages={tunnelPages}
            testID="workspace-scripts-menu"
          >
            {scripts.map((script) => (
              <ScriptRow
                key={script.scriptName}
                script={script}
                liveTerminalIdSet={liveTerminalIdSet}
                actions={actions}
                onViewTerminal={onViewTerminal}
                onOpenUrlInBrowserTab={onOpenUrlInBrowserTab}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  splitButton: {
    height: HEADER_CONTROL_HEIGHT,
    flexDirection: "row",
    alignItems: "stretch",
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    overflow: "hidden",
  },
  splitButtonPrimary: {
    paddingHorizontal: {
      xs: theme.spacing[3],
      md: theme.spacing[2],
    },
    justifyContent: "center",
  },
  splitButtonPrimaryHovered: {
    backgroundColor: theme.colors.surface2,
  },
  splitButtonText: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.fontSize.base * 1.5,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
  splitButtonContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: {
      xs: theme.spacing[1.5],
      md: theme.spacing[1],
    },
    minHeight: theme.fontSize.base * 1.5,
  },
  scriptHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    minHeight: MENU_ITEM_HEIGHT,
  },
  scriptName: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    lineHeight: 18,
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
  },
  scriptNameActive: {
    color: theme.colors.foreground,
  },
  spacer: {
    flex: 1,
    minWidth: 0,
  },
  // Host sub-rows sit under their service: the localhost address, then its tunnel. Each row
  // carries its own horizontal inset so a row can also be a flyout anchor spanning the surface.
  hostList: {
    marginTop: 2,
  },
  hostRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 2,
    minHeight: 18,
  },
  routeDisplay: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  leadingSlot: {
    width: 14,
    height: 14,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  hostLabel: {
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    lineHeight: 14,
    color: theme.colors.foregroundMuted,
  },
  hostLabelActive: {
    color: theme.colors.foreground,
  },
  hostLabelDanger: {
    color: theme.colors.statusDanger,
  },
  iconActionButton: {
    padding: 2,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
