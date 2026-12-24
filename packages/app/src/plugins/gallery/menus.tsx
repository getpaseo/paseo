import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import BookOpen from "lucide-react-native/icons/book-open";
import Bug from "lucide-react-native/icons/bug";
import Code2 from "lucide-react-native/icons/code-xml";
import FileText from "lucide-react-native/icons/file-text";
import Globe from "lucide-react-native/icons/globe";
import Heart from "lucide-react-native/icons/heart";
import History from "lucide-react-native/icons/rotate-ccw-clock";
import MessageSquare from "lucide-react-native/icons/message-square";
import MoreHorizontal from "lucide-react-native/icons/ellipsis";
import Package from "lucide-react-native/icons/package";
import PackagePlus from "lucide-react-native/icons/package-plus";
import Power from "lucide-react-native/icons/power";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import ShieldCheck from "lucide-react-native/icons/shield-check";
import ShieldOff from "lucide-react-native/icons/shield-off";
import Trash2 from "lucide-react-native/icons/trash";
import type { PluginListItem, PluginLogEntry } from "@getpaseo/protocol/messages";
import {
  pluginReportBugUrl,
  pluginSafeHttpsUrl,
  pluginSafeLinks,
  type PluginListing,
} from "@getpaseo/protocol/plugin-registry";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  iconButtonChromeHang,
  useIconButtonChromeGlyphSize,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping, mutedIconColorMapping } from "@/components/ui/icon-color";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";
import { useFetchQuery } from "@/data/query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  pluginExecutionApprovals,
  usePluginExecutionDecision,
  type PluginExecutionDecision,
} from "@/plugins/execution-approval";
import { pluginDisplayName } from "@/plugins/plugin-list";
import type { Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { pluginErrorText } from "./error-text";
import { InstallPluginSheet } from "./install-sheet";
import type { PluginChange, PluginOperationKind } from "./operations";
import { manageableHosts, readyHosts } from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

const SUBMIT_PLUGIN_URL =
  "https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml";
const ThemedMore = withUnistyles(MoreHorizontal);
const dangerIconMapping = (theme: Theme) => ({ color: theme.colors.statusDanger });
const ThemedPackagePlus = withUnistyles(PackagePlus);
const ThemedPower = withUnistyles(Power);
const ThemedArrow = withUnistyles(ArrowUpRight);
const ThemedRotate = withUnistyles(RotateCw);
const ThemedShieldAlert = withUnistyles(ShieldAlert);
const ThemedShieldCheck = withUnistyles(ShieldCheck);
const ThemedShieldOff = withUnistyles(ShieldOff);
const ThemedLogs = withUnistyles(FileText);
const ThemedTrash = withUnistyles(Trash2);
const ThemedBug = withUnistyles(Bug);
const ThemedPackage = withUnistyles(Package);
const ThemedGlobe = withUnistyles(Globe);
const ThemedBook = withUnistyles(BookOpen);
const ThemedMessage = withUnistyles(MessageSquare);
const ThemedCode = withUnistyles(Code2);
const ThemedHeart = withUnistyles(Heart);
const ThemedHistory = withUnistyles(History);
const installIcon = <ThemedPackagePlus size={14} uniProps={mutedIconColorMapping} />;
const powerIcon = <ThemedPower size={14} uniProps={mutedIconColorMapping} />;
const linkIcon = <ThemedArrow size={14} uniProps={mutedIconColorMapping} />;
const reloadIcon = <ThemedRotate size={14} uniProps={mutedIconColorMapping} />;
const requiredIcon = <ThemedShieldAlert size={14} uniProps={mutedIconColorMapping} />;
const shieldAllowIcon = <ThemedShieldCheck size={14} uniProps={mutedIconColorMapping} />;
const shieldBlockIcon = <ThemedShieldOff size={14} uniProps={mutedIconColorMapping} />;
const logsIcon = <ThemedLogs size={14} uniProps={mutedIconColorMapping} />;
const removeIcon = <ThemedTrash size={14} uniProps={dangerIconMapping} />;
const bugIcon = <ThemedBug size={14} uniProps={mutedIconColorMapping} />;
const packageIcon = <ThemedPackage size={14} uniProps={mutedIconColorMapping} />;
const globeIcon = <ThemedGlobe size={14} uniProps={mutedIconColorMapping} />;
const bookIcon = <ThemedBook size={14} uniProps={mutedIconColorMapping} />;
const messageIcon = <ThemedMessage size={14} uniProps={mutedIconColorMapping} />;
const codeIcon = <ThemedCode size={14} uniProps={mutedIconColorMapping} />;
const heartIcon = <ThemedHeart size={14} uniProps={mutedIconColorMapping} />;
const historyIcon = <ThemedHistory size={14} uniProps={mutedIconColorMapping} />;

function actionLinkIcon(icon?: string) {
  switch (icon) {
    case "globe":
      return globeIcon;
    case "book":
      return bookIcon;
    case "bug":
      return bugIcon;
    case "message":
      return messageIcon;
    case "code":
      return codeIcon;
    case "heart":
      return heartIcon;
    case "changelog":
      return historyIcon;
    default:
      return linkIcon;
  }
}

function reportBugUrl(repositoryUrl?: string): string | undefined {
  return repositoryUrl ? pluginReportBugUrl(repositoryUrl) : undefined;
}

type TriggerState = PressableStateCallbackType & { hovered?: boolean; open?: boolean };
// The trigger hangs by how far its frame reaches past the glyph, so the glyph sits on the trailing
// content rail and the frame does not grow the row.
const TRIGGER_HANG = iconButtonChromeHang("small");

function MenuTrigger({ label, testID }: { label: string; testID: string }) {
  const compact = useIsCompactFormFactor();
  const style = useIconButtonChromeStyle({ size: "small", compact, style: styles.trigger });
  const glyphSize = useIconButtonChromeGlyphSize("small", compact);
  return (
    <DropdownMenuTrigger
      accessibilityRole="button"
      accessibilityLabel={label}
      style={style}
      testID={testID}
    >
      {({ hovered, open }: TriggerState) => (
        <ThemedMore
          size={glyphSize}
          uniProps={hovered || open ? foregroundIconColorMapping : mutedIconColorMapping}
        />
      )}
    </DropdownMenuTrigger>
  );
}

/** The screen's occasional actions: install from a source, turn plugins off, submit a plugin. */
export function PluginGalleryMenu({ gallery }: { gallery: PluginGallery }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { scope, shown } = gallery;
  const sourceInstallSupported = manageableHosts(readyHosts(shown)).some(
    (host) => host.installs.sources,
  );
  // Turning every plugin off is a decision about one host.
  const host = scope.kind === "host" ? scope.host : null;
  const { config, patchConfig } = useDaemonConfig(host?.serverId ?? null);
  const [installing, setInstalling] = useState(false);
  const pluginsOn = config?.pluginsEnabled === true;
  const openInstall = useCallback(() => setInstalling(true), []);
  const closeInstall = useCallback(() => setInstalling(false), []);
  const toggle = useCallback(async () => {
    try {
      await patchConfig({ pluginsEnabled: !pluginsOn });
      toast.show(
        pluginsOn
          ? t("settings.plugins.feedback.globalDisabled")
          : t("settings.plugins.feedback.globalEnabled"),
        { variant: "success" },
      );
    } catch (error) {
      toast.error(pluginErrorText(error));
    }
  }, [patchConfig, pluginsOn, t, toast]);
  const submit = useCallback(() => void openExternalUrl(SUBMIT_PLUGIN_URL), []);
  const label = t("settings.plugins.gallery.menu");
  return (
    <>
      <DropdownMenu>
        <MenuTrigger label={label} testID="plugin-gallery-menu" />
        <DropdownMenuContent align="end" width={220} sheetTitle={label}>
          {sourceInstallSupported ? (
            <DropdownMenuItem leading={installIcon} onSelect={openInstall}>
              {t("settings.plugins.gallery.actions.installFromSource")}
            </DropdownMenuItem>
          ) : null}
          {host?.canManage ? (
            <DropdownMenuItem leading={powerIcon} onSelect={toggle} disabled={!config}>
              {pluginsOn
                ? t("settings.plugins.gallery.actions.turnOff")
                : t("settings.plugins.gallery.actions.turnOnAll")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem leading={linkIcon} onSelect={submit}>
            {t("settings.plugins.gallery.actions.submit")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {installing ? (
        <InstallPluginSheet gallery={gallery} target={SOURCE_TARGET} onClose={closeInstall} />
      ) : null}
    </>
  );
}
const SOURCE_TARGET = { kind: "source" } as const;

interface SafeActionLink {
  label: string;
  url: string;
  icon?: string;
}

function collectSafeLinks(listing?: PluginListing): SafeActionLink[] {
  return listing ? pluginSafeLinks(listing) : [];
}

function CustomLinkMenuItem({ entry }: { entry: SafeActionLink }) {
  const onSelect = useCallback(() => {
    void openExternalUrl(entry.url);
  }, [entry.url]);
  return (
    <DropdownMenuItem leading={actionLinkIcon(entry.icon)} onSelect={onSelect}>
      {entry.label}
    </DropdownMenuItem>
  );
}

function ListingMenuItems({
  repoHref,
  bugHref,
  npmHref,
  customLinks,
}: {
  repoHref?: string;
  bugHref?: string;
  npmHref?: string;
  customLinks: readonly SafeActionLink[];
}) {
  const { t } = useTranslation();
  const openRepository = useCallback(() => {
    if (repoHref) void openExternalUrl(repoHref);
  }, [repoHref]);
  const openBug = useCallback(() => {
    if (bugHref) void openExternalUrl(bugHref);
  }, [bugHref]);
  const openNpm = useCallback(() => {
    if (npmHref) void openExternalUrl(npmHref);
  }, [npmHref]);
  const hasBuiltIn = Boolean(repoHref || bugHref || npmHref);
  return (
    <>
      {repoHref ? (
        <DropdownMenuItem leading={linkIcon} onSelect={openRepository}>
          {t("settings.plugins.gallery.actions.repository")}
        </DropdownMenuItem>
      ) : null}
      {bugHref ? (
        <DropdownMenuItem leading={bugIcon} onSelect={openBug}>
          {t("settings.plugins.gallery.actions.reportBug")}
        </DropdownMenuItem>
      ) : null}
      {npmHref ? (
        <DropdownMenuItem leading={packageIcon} onSelect={openNpm}>
          {t("settings.plugins.gallery.actions.viewOnNpm")}
        </DropdownMenuItem>
      ) : null}
      {customLinks.length > 0 && hasBuiltIn ? <DropdownMenuSeparator /> : null}
      {customLinks.map((entry) => (
        <CustomLinkMenuItem key={`${entry.label}-${entry.url}`} entry={entry} />
      ))}
    </>
  );
}

function InstalledMenuHeader({
  plugin,
  canManage,
  logsSupported,
  requiredSupported,
  clientDecision,
  pendingAction,
  hasListingLinks,
  onReload,
  onOpenLogs,
  onToggleRequired,
  onToggleClientExecution,
}: {
  plugin: PluginListItem;
  canManage: boolean;
  logsSupported: boolean;
  requiredSupported: boolean;
  clientDecision: PluginExecutionDecision | null;
  pendingAction?: PluginOperationKind;
  hasListingLinks: boolean;
  onReload(): void;
  onOpenLogs(): void;
  onToggleRequired(): void;
  onToggleClientExecution(): void;
}) {
  const { t } = useTranslation();
  const isRequired = plugin.required === true;
  return (
    <>
      {canManage ? (
        <DropdownMenuItem
          leading={reloadIcon}
          onSelect={onReload}
          disabled={!plugin.enabled || pendingAction !== undefined}
          status={pendingAction === "reload" ? "pending" : "idle"}
          pendingLabel={t("settings.plugins.actions.reloading")}
        >
          {t("settings.plugins.actions.reload")}
        </DropdownMenuItem>
      ) : null}
      {canManage && requiredSupported ? (
        <DropdownMenuCheckboxItem
          leading={requiredIcon}
          checked={isRequired}
          onToggle={onToggleRequired}
          closeOnSelect
          disabled={pendingAction !== undefined || (!isRequired && plugin.status !== "running")}
          status={pendingAction === "require" || pendingAction === "unrequire" ? "pending" : "idle"}
          pendingLabel={t("settings.plugins.required.saving")}
          description={t("settings.plugins.required.description")}
          testID={`plugin-required-${plugin.id}`}
        >
          {t("settings.plugins.required.label")}
        </DropdownMenuCheckboxItem>
      ) : null}
      {canManage && logsSupported ? (
        <DropdownMenuItem leading={logsIcon} onSelect={onOpenLogs}>
          {t("settings.plugins.logs.action")}
        </DropdownMenuItem>
      ) : null}
      {clientDecision !== null ? (
        <DropdownMenuItem
          leading={clientDecision === "approved" ? shieldBlockIcon : shieldAllowIcon}
          onSelect={onToggleClientExecution}
        >
          {clientDecision === "approved"
            ? t("settings.plugins.clientExecution.blockAction")
            : t("settings.plugins.clientExecution.allowAction")}
        </DropdownMenuItem>
      ) : null}
      {hasListingLinks ? <DropdownMenuSeparator /> : null}
    </>
  );
}

function InstalledMenuRemove({
  canManage,
  pendingAction,
  onRemove,
}: {
  canManage: boolean;
  pendingAction?: PluginOperationKind;
  onRemove(): void;
}) {
  const { t } = useTranslation();
  if (!canManage) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        destructive
        leading={removeIcon}
        onSelect={onRemove}
        disabled={pendingAction !== undefined}
        status={pendingAction === "remove" ? "pending" : "idle"}
        pendingLabel={t("settings.plugins.actions.removing")}
      >
        {t("settings.plugins.actions.remove")}
      </DropdownMenuItem>
    </>
  );
}

/** Without the right to manage, only this app's choice to run the plugin's code is left. */
function hasInstalledItems(
  plugin: PluginListItem | undefined,
  canManage: boolean,
  clientDecision: PluginExecutionDecision | null,
): boolean {
  return plugin !== undefined && (canManage || clientDecision !== null);
}

function listingNpmUrl(listing?: PluginListing): string | undefined {
  if (listing?.artifact.kind === "npm" && listing.artifact.package) {
    return `https://www.npmjs.com/package/${listing.artifact.package}`;
  }
  return undefined;
}

function usePluginClientExecutionToggle(serverId: string, plugin?: PluginListItem) {
  const { t } = useTranslation();
  const toast = useToast();
  const decision = usePluginExecutionDecision(serverId, plugin?.id ?? "");
  const toggle = useCallback(() => {
    if (!plugin || decision === null) return;
    const nextDecision: PluginExecutionDecision = decision === "approved" ? "declined" : "approved";
    pluginExecutionApprovals.setDecision(serverId, plugin.id, nextDecision);
    const toastKey =
      nextDecision === "approved"
        ? "settings.plugins.clientExecution.allowedToast"
        : "settings.plugins.clientExecution.blockedToast";
    toast.show(t(toastKey, { name: pluginDisplayName(plugin) }), { variant: "success" });
  }, [decision, plugin, serverId, t, toast]);
  return { decision, toggle };
}

/** One plugin's actions menu on its page (works for both installed plugins and directory listings). */
export function PluginActionsMenu({
  serverId,
  plugin,
  canManage,
  listing,
  displayName,
  repositoryUrl,
  pendingAction,
  onChange,
  onRemove,
}: {
  serverId: string;
  plugin?: PluginListItem;
  /** Whether this account can reload, require, read the logs of or remove the installed plugin. */
  canManage: boolean;
  listing?: PluginListing;
  displayName?: string;
  repositoryUrl?: string;
  pendingAction?: PluginOperationKind;
  onChange?(change: PluginChange): void;
  onRemove?(): void;
}) {
  const { t } = useTranslation();
  // COMPAT(pluginLogs): added in v0.4.0, remove gate after 2027-08-16.
  const logsSupported = useHostFeature(serverId, "pluginLogs");
  // COMPAT(pluginRequired): added in v0.20.4, remove gate after 2027-06-09.
  const requiredSupported = useHostFeature(serverId, "pluginRequired");
  const { decision: clientDecision, toggle: toggleClientExecution } =
    usePluginClientExecutionToggle(serverId, plugin);
  const [logsOpen, setLogsOpen] = useState(false);
  const reload = useCallback(() => onChange?.("reload"), [onChange]);
  const remove = useCallback(() => onRemove?.(), [onRemove]);
  const toggleRequired = useCallback(
    () => onChange?.(plugin?.required ? "unrequire" : "require"),
    [onChange, plugin?.required],
  );
  const openLogs = useCallback(() => setLogsOpen(true), []);
  const closeLogs = useCallback(() => setLogsOpen(false), []);
  const repoHref = pluginSafeHttpsUrl(repositoryUrl ?? listing?.repository.url);
  const bugHref = reportBugUrl(repoHref);
  const npmHref = listingNpmUrl(listing);
  const customLinks = useMemo(() => collectSafeLinks(listing), [listing]);
  const hasListingLinks = Boolean(repoHref || bugHref || npmHref || customLinks.length > 0);
  if (!hasInstalledItems(plugin, canManage, clientDecision) && !hasListingLinks) return null;

  const fallbackName = plugin ? pluginDisplayName(plugin) : (listing?.name ?? "");
  const label = t("settings.plugins.actions.menu", { name: displayName ?? fallbackName });
  const testId = plugin
    ? `plugin-actions-${plugin.id}`
    : `plugin-actions-${listing?.id ?? "listing"}`;

  return (
    <>
      <DropdownMenu>
        <MenuTrigger label={label} testID={testId} />
        <DropdownMenuContent align="end" width={230} sheetTitle={label}>
          {plugin ? (
            <InstalledMenuHeader
              plugin={plugin}
              canManage={canManage}
              logsSupported={logsSupported}
              requiredSupported={requiredSupported}
              clientDecision={clientDecision}
              pendingAction={pendingAction}
              hasListingLinks={hasListingLinks}
              onReload={reload}
              onOpenLogs={openLogs}
              onToggleRequired={toggleRequired}
              onToggleClientExecution={toggleClientExecution}
            />
          ) : null}
          <ListingMenuItems
            repoHref={repoHref}
            bugHref={bugHref}
            npmHref={npmHref}
            customLinks={customLinks}
          />
          {plugin ? (
            <InstalledMenuRemove
              canManage={canManage}
              pendingAction={pendingAction}
              onRemove={remove}
            />
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {plugin && logsOpen ? (
        <PluginLogsSheet serverId={serverId} plugin={plugin} onClose={closeLogs} />
      ) : null}
    </>
  );
}

function PluginLogsSheet({
  serverId,
  plugin,
  onClose,
}: {
  serverId: string;
  plugin: PluginListItem;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const pluginId = plugin.id;
  const logs = useFetchQuery({
    queryKey: ["plugin-logs", serverId, pluginId],
    queryFn: () => {
      if (!client) throw new Error("Plugin host is offline");
      return client.getPluginLogs(pluginId);
    },
    enabled: Boolean(client),
    dataShape: "list",
    staleTimeMs: 0,
  });
  const refresh = useCallback(() => {
    void logs.refetch();
  }, [logs]);
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("settings.plugins.logs.title", { name: pluginDisplayName(plugin) }),
      actions: (
        <SheetHeaderIconButton
          icon={RotateCw}
          label={
            logs.isFetching
              ? t("settings.plugins.logs.refreshing")
              : t("settings.plugins.logs.refresh")
          }
          onPress={refresh}
          busy={logs.isFetching}
        />
      ),
    }),
    [logs.isFetching, plugin, refresh, t],
  );

  let content = <Text style={styles.logsState}>{t("settings.plugins.logs.loading")}</Text>;
  if (logs.isError) {
    content = (
      <Alert
        size="sm"
        variant="error"
        title={t("settings.plugins.logs.errorTitle")}
        description={pluginErrorText(logs.error)}
      >
        <Button variant="outline" onPress={refresh}>
          {t("settings.plugins.logs.refresh")}
        </Button>
      </Alert>
    );
  } else if (!logs.isLoading) {
    content = logs.data?.length ? (
      <View style={styles.logList}>
        {logs.data.map((entry: PluginLogEntry) => (
          <View key={entry.sequence} style={styles.logEntry}>
            <Text style={entry.stream === "stderr" ? styles.logStderr : styles.logStdout}>
              {entry.timestamp} {entry.stream}
            </Text>
            <Text style={styles.logMessage}>{entry.message}</Text>
          </View>
        ))}
      </View>
    ) : (
      <Text style={styles.logsState}>{t("settings.plugins.logs.empty")}</Text>
    );
  }

  return (
    <AdaptiveModalSheet header={header} visible onClose={onClose} testID="plugin-logs-sheet">
      {content}
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: { marginVertical: TRIGGER_HANG, marginRight: TRIGGER_HANG },
  logsState: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
    paddingVertical: theme.spacing[6],
  },
  logList: { gap: theme.spacing[2] },
  logEntry: {
    padding: theme.spacing[3],
    gap: theme.spacing[1],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.md,
  },
  logStdout: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  logStderr: {
    color: theme.colors.statusDanger,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
  logMessage: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.base,
  },
}));
