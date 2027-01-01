import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import BookOpen from "lucide-react-native/icons/book-open";
import Bug from "lucide-react-native/icons/bug";
import Code2 from "lucide-react-native/icons/code-xml";
import Globe from "lucide-react-native/icons/globe";
import Heart from "lucide-react-native/icons/heart";
import History from "lucide-react-native/icons/rotate-ccw-clock";
import MessageSquare from "lucide-react-native/icons/message-square";
import Package from "lucide-react-native/icons/package";
import PackagePlus from "lucide-react-native/icons/package-plus";
import Power from "lucide-react-native/icons/power";
import RotateCw from "lucide-react-native/icons/rotate-cw";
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
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  iconButtonChromeHang,
  useIconButtonChromeGlyphSize,
  useIconButtonChromeHitSlop,
  useIconButtonChromeScope,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { Icon } from "@/components/ui/icon";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";
import { useHostQuery } from "@/data/host-query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { openExternalUrl } from "@/utils/open-external-url";
import { InstallPluginSheet } from "./install-sheet";
import { InstalledPluginItems, UninstallItem, useInstalledActions } from "./installed-actions";
import type { PluginChange, PluginOperationKind } from "./operations";
import { manageableHosts, readyHosts, type PluginHost } from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";
import { toErrorMessage } from "@/utils/error-messages";

const SUBMIT_PLUGIN_URL =
  "https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml";
const ThemedPackagePlus = withUnistyles(PackagePlus);
const ThemedPower = withUnistyles(Power);
const ThemedArrow = withUnistyles(ArrowUpRight);
const ThemedBug = withUnistyles(Bug);
const ThemedPackage = withUnistyles(Package);
const ThemedGlobe = withUnistyles(Globe);
const ThemedBook = withUnistyles(BookOpen);
const ThemedMessage = withUnistyles(MessageSquare);
const ThemedCode = withUnistyles(Code2);
const ThemedHeart = withUnistyles(Heart);
const ThemedHistory = withUnistyles(History);
const ThemedSpinner = withUnistyles(LoadingSpinner);
const installIcon = <ThemedPackagePlus size={14} uniProps={mutedIconColorMapping} />;
const powerIcon = <ThemedPower size={14} uniProps={mutedIconColorMapping} />;
const linkIcon = <ThemedArrow size={14} uniProps={mutedIconColorMapping} />;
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
/** How far the ⋯ dots stop short of their glyph box. */
export const MORE_INK_INSET = { touch: 3, pointer: 2 };
// The trigger hangs by how far its frame reaches past the glyph, so the frame does not grow the row.
// Its trailing side hangs further by the dots' inset, which puts the dots on the content rail.
const TRIGGER_HANG = iconButtonChromeHang("small");
const TRIGGER_TRAILING_HANG = iconButtonChromeHang("small", MORE_INK_INSET);

/** The ⋯ that opens a menu. */
export function MenuTrigger({
  label,
  testID,
  pending = false,
}: {
  label: string;
  testID: string;
  /** Something chosen from the menu is still running; a spinner stands in for the dots. */
  pending?: boolean;
}) {
  const compact = useIsCompactFormFactor();
  const scope = useIconButtonChromeScope();
  const inPill = scope === "pill";
  const style = useIconButtonChromeStyle({
    size: "small",
    compact,
    style: inPill ? undefined : styles.trigger,
  });
  const glyphSize = useIconButtonChromeGlyphSize("small", compact);
  const hitSlop = useIconButtonChromeHitSlop("small");
  return (
    <DropdownMenuTrigger
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={hitSlop}
      style={style}
      testID={testID}
    >
      {({ hovered, open }: TriggerState) =>
        pending ? (
          <ThemedSpinner size={glyphSize} uniProps={mutedIconColorMapping} />
        ) : (
          <Icon
            name="more"
            bareSize={glyphSize}
            tone={hovered || open ? "foreground" : undefined}
          />
        )
      }
    </DropdownMenuTrigger>
  );
}

/** Turns every plugin on one host off or on. */
function HostPluginsItem({ host, named }: { host: PluginHost; named: boolean }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { patchConfig } = useDaemonConfig(host.serverId);
  const { label, pluginsEnabled } = host;
  const toggle = useCallback(async () => {
    const [title, titleOnHost] = pluginsEnabled
      ? (["feedback.globalDisabled", "gallery.hosts.pluginsDisabled"] as const)
      : (["feedback.globalEnabled", "gallery.hosts.pluginsEnabled"] as const);
    try {
      await patchConfig({ pluginsEnabled: !pluginsEnabled });
      const message = named
        ? t(`settings.plugins.${titleOnHost}`, { host: label })
        : t(`settings.plugins.${title}`);
      toast.show(message, { variant: "success" });
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  }, [label, named, patchConfig, pluginsEnabled, t, toast]);
  const action = pluginsEnabled ? "disableAll" : "enableAll";
  return (
    <DropdownMenuItem
      leading={powerIcon}
      onSelect={toggle}
      disabled={pluginsEnabled === undefined}
      testID={`plugin-gallery-power-${host.serverId}`}
    >
      {named
        ? t(`settings.plugins.gallery.hosts.${action}`, { host: label })
        : t(`settings.plugins.gallery.actions.${action}`)}
    </DropdownMenuItem>
  );
}

/** The screen's occasional actions: install from a source, submit a plugin, turn a host's off. */
export function PluginGalleryMenu({ gallery }: { gallery: PluginGallery }) {
  const { t } = useTranslation();
  const manageable = manageableHosts(readyHosts(gallery.hosts));
  const named = gallery.hosts.length > 1;
  const [installing, setInstalling] = useState(false);
  const openInstall = useCallback(() => setInstalling(true), []);
  const closeInstall = useCallback(() => setInstalling(false), []);
  const submit = useCallback(() => void openExternalUrl(SUBMIT_PLUGIN_URL), []);
  const label = t("settings.plugins.gallery.menu");
  return (
    <>
      <DropdownMenu>
        <MenuTrigger label={label} testID="plugin-gallery-menu" />
        <DropdownMenuContent align="end" width={named ? 340 : 220} sheetTitle={label}>
          {manageable.some((host) => host.installs.sources) ? (
            <DropdownMenuItem leading={installIcon} onSelect={openInstall}>
              {t("settings.plugins.gallery.actions.installFromSource")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem leading={linkIcon} onSelect={submit}>
            {t("settings.plugins.gallery.actions.submit")}
          </DropdownMenuItem>
          {manageable.map((host) => (
            <HostPluginsItem key={host.serverId} host={host} named={named} />
          ))}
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

interface ListingLinks {
  repoHref?: string;
  bugHref?: string;
  npmHref?: string;
  customLinks: readonly SafeActionLink[];
}

/** Where a plugin's menu can lead, or null when it leads nowhere. */
function listingLinks(listing?: PluginListing, repositoryUrl?: string): ListingLinks | null {
  const repoHref = pluginSafeHttpsUrl(repositoryUrl ?? listing?.repository.url);
  const bugHref = reportBugUrl(repoHref);
  const npmHref = listingNpmUrl(listing);
  const customLinks = collectSafeLinks(listing);
  if (!repoHref && !bugHref && !npmHref && customLinks.length === 0) return null;
  return { repoHref, bugHref, npmHref, customLinks };
}

function ListingMenuItems({ repoHref, bugHref, npmHref, customLinks }: ListingLinks) {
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

function listingNpmUrl(listing?: PluginListing): string | undefined {
  if (listing?.artifact.kind === "npm" && listing.artifact.package) {
    return `https://www.npmjs.com/package/${listing.artifact.package}`;
  }
  return undefined;
}

/** One plugin's actions menu, on its page or its row. Installed plugins and listings both have one. */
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
  togglesPlugin = false,
  pending,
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
  /** Leads with Enable or Disable, where the menu stands without a switch beside it. */
  togglesPlugin?: boolean;
  /** Shows on the trigger that a change is running. */
  pending?: boolean;
}) {
  const { t } = useTranslation();
  const available = useInstalledActions(serverId, plugin, canManage);
  // A page with a switch for the plugin does not repeat it in the menu.
  const actions = togglesPlugin ? available : available.filter((action) => action !== "power");
  const [logsOpen, setLogsOpen] = useState(false);
  const change = useCallback((next: PluginChange) => onChange?.(next), [onChange]);
  const remove = useCallback(() => onRemove?.(), [onRemove]);
  const openLogs = useCallback(() => setLogsOpen(true), []);
  const closeLogs = useCallback(() => setLogsOpen(false), []);
  const links = useMemo(() => listingLinks(listing, repositoryUrl), [listing, repositoryUrl]);
  if (actions.length === 0 && !links) return null;

  const fallbackName = plugin ? pluginDisplayName(plugin) : (listing?.name ?? "");
  const label = t("settings.plugins.actions.menu", { name: displayName ?? fallbackName });
  const testId = plugin
    ? `plugin-actions-${plugin.id}`
    : `plugin-actions-${listing?.id ?? "listing"}`;

  return (
    <>
      <DropdownMenu>
        <MenuTrigger label={label} testID={testId} pending={pending} />
        <DropdownMenuContent align="end" width={230} sheetTitle={label} scrollable>
          {plugin ? (
            <InstalledPluginItems
              serverId={serverId}
              plugin={plugin}
              actions={actions}
              pendingAction={pendingAction}
              onChange={change}
              onOpenLogs={openLogs}
            />
          ) : null}
          {actions.length > 0 && links ? <DropdownMenuSeparator /> : null}
          {links ? <ListingMenuItems {...links} /> : null}
          {actions.includes("uninstall") ? (
            <>
              <DropdownMenuSeparator />
              <UninstallItem pendingAction={pendingAction} onSelect={remove} />
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {plugin && logsOpen ? (
        <PluginLogsSheet serverId={serverId} plugin={plugin} onClose={closeLogs} />
      ) : null}
    </>
  );
}

export function PluginLogsSheet({
  serverId,
  plugin,
  onClose,
}: {
  serverId: string;
  plugin: PluginListItem;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const pluginId = plugin.id;
  const logs = useHostQuery({
    serverId,
    queryKey: ["plugin-logs", serverId, pluginId],
    read: (hostClient) => hostClient.getPluginLogs(pluginId),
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
        description={toErrorMessage(logs.error)}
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
  trigger: { marginVertical: TRIGGER_HANG, marginRight: TRIGGER_TRAILING_HANG },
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
