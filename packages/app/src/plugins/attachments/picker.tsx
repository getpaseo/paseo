import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  type ReactElement,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PluginAttachmentItem, PluginSerializableIcon } from "@getpaseo/plugin";
import type { PluginAttachmentSourceContribution } from "../types";
import { searchPluginAttachments } from "@getpaseo/plugin/client/host";
import type { UserComposerAttachment } from "@/attachments/types";
import type { AttachmentMenuItem } from "@/composer/input/input";
import {
  Combobox,
  ComboboxItem,
  type ComboboxOption,
  type ComboboxProps,
} from "@/components/ui/combobox";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { useLocalQuery } from "@/data/query";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { PluginIconView } from "../icons";
import { useInstalledPlugins } from "../registry";
import type { InstalledPlugin } from "../types";
import { createPluginResourceAttachment, togglePluginResourceAttachment } from "./model";
import { attachmentSearchEmptyText, attachmentSourceMenuLabel } from "./presentation";

const SEARCH_STALE_TIME_MS = 30_000;
const REMOTE_CONSENT_DISCLOSURE =
  "Readable results will be copied to this app. Your selected snapshot goes to the destination host when you send.";
const EMPTY_ATTACHMENT_ITEMS: PluginAttachmentItem[] = [];
const iconColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function SourceIcon({ icon, color = "" }: { icon: PluginSerializableIcon; color?: string }) {
  return <PluginIconView icon={icon} size={ICON_SIZE.md} color={color} />;
}

const ThemedSourceIcon = withUnistyles(SourceIcon);

interface InstalledAttachmentSource {
  plugin: InstalledPlugin;
  source: PluginAttachmentSourceContribution;
  key: string;
  hostLabel: string;
  remote: boolean;
}

interface PluginAttachmentPickerInput {
  targetKey: string;
  serverId: string;
  attachments: UserComposerAttachment[];
  onChangeAttachments: (attachments: UserComposerAttachment[]) => void;
  anchorRef: RefObject<View | null>;
}

interface PluginAttachmentPickerBinding {
  menuItems: AttachmentMenuItem[];
  newAgentShortcutItems: AttachmentMenuItem[];
  picker: ReactElement | null;
}

function installedAttachmentSources(
  plugins: InstalledPlugin[],
  serverId: string,
  hosts: readonly { serverId: string; label: string }[],
): InstalledAttachmentSource[] {
  return plugins.flatMap((plugin) =>
    plugin.attachmentSources
      .filter((source) => plugin.serverId === serverId || source.crossHost === true)
      .map((source) => ({
        plugin,
        source,
        key: `${plugin.serverId}/${plugin.id}/${source.id}`,
        hostLabel:
          hosts.find((host) => host.serverId === plugin.serverId)?.label ?? plugin.serverId,
        remote: plugin.serverId !== serverId,
      })),
  );
}

function attachmentOptions(items: PluginAttachmentItem[]): ComboboxOption[] {
  return items.map((item) => {
    const isChatHistory = item.contextKind === "chat_history";
    return {
      id: item.id,
      label: isChatHistory ? item.title : `${item.identifier} ${item.title}`,
      description: item.subtitle,
      ...(isChatHistory ? { descriptionLayout: "stacked", searchText: item.identifier } : {}),
    };
  });
}

function sourceOfflineMessage(hostLabel: string): string {
  return `Source host ${hostLabel} is offline`;
}

function useAttachmentSearch({
  active,
  query,
  enabled,
}: {
  active: InstalledAttachmentSource | null;
  query: string;
  enabled: boolean;
}) {
  const connected = useHostRuntimeIsConnected(active?.plugin.serverId ?? "");
  const offlineMessage =
    active?.remote && !connected ? sourceOfflineMessage(active.hostLabel) : null;
  const sourceKey = active ? [active.plugin.serverId, active.plugin.id, active.source.id] : [];
  const trimmedQuery = query.trim();
  const search = useLocalQuery(
    {
      queryKey: ["plugin-attachment-search", ...sourceKey, trimmedQuery],
      queryFn: async () => {
        if (!active) throw new Error("Plugin host is offline");
        return searchPluginAttachments(
          active.source,
          (method, rpcInput) => active.plugin.invoke(method, rpcInput),
          trimmedQuery,
        );
      },
      enabled: enabled && active !== null && !offlineMessage,
      dataShape: "list",
      staleTimeMs: SEARCH_STALE_TIME_MS,
      retry: false,
    },
    active?.plugin.queryClient,
  );
  const wasConnectedRef = useRef(connected);
  useEffect(() => {
    const wasConnected = wasConnectedRef.current;
    wasConnectedRef.current = connected;
    // Remote queries resume via `enabled`; local queries stay enabled across disconnects.
    if (!wasConnected && connected && active?.remote === false && enabled && search.error) {
      void search.refetch();
    }
  }, [active, connected, enabled, search]);
  // Cached matches must not become selectable while the source is disconnected.
  const items =
    offlineMessage || search.error
      ? EMPTY_ATTACHMENT_ITEMS
      : (search.data?.items ?? EMPTY_ATTACHMENT_ITEMS);
  return { items, offlineMessage, search };
}

export function usePluginAttachmentPicker(
  input: PluginAttachmentPickerInput,
): PluginAttachmentPickerBinding {
  const { t } = useTranslation();
  const plugins = useInstalledPlugins();
  const hosts = useHosts();
  const sources = useMemo(
    () => installedAttachmentSources(plugins, input.serverId, hosts),
    [input.serverId, plugins, hosts],
  );
  const [activeKey, setActiveKey] = useKeyedState<string | null>(input.targetKey, null);
  const [approvedRemoteKey, setApprovedRemoteKey] = useKeyedState<string | null>(
    input.targetKey,
    null,
  );
  const [query, setQuery] = useKeyedState(input.targetKey, "");
  const active = sources.find((candidate) => candidate.key === activeKey) ?? null;
  const destinationConnected = useHostRuntimeIsConnected(input.serverId);
  const awaitingRemoteConsent = active?.remote === true && approvedRemoteKey !== active.key;
  const { items, offlineMessage, search } = useAttachmentSearch({
    active,
    query,
    enabled: !awaitingRemoteConsent && (active?.remote !== true || destinationConnected),
  });
  const options = useMemo(() => attachmentOptions(items), [items]);
  const close = useCallback(() => {
    setActiveKey(null);
    setApprovedRemoteKey(null);
    setQuery("");
  }, [setActiveKey, setApprovedRemoteKey, setQuery]);
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) close();
    },
    [close],
  );
  const handleApproveRemote = useCallback(() => {
    if (active) setApprovedRemoteKey(active.key);
  }, [active, setApprovedRemoteKey]);
  const handleSelect = useCallback(
    (itemId: string) => {
      if (!active) return;
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) return;
      const attachment = createPluginResourceAttachment(
        {
          pluginId: active.plugin.id,
          sourceId: active.source.id,
          sourceTitle: active.remote
            ? `${active.plugin.i18n.resolve(active.source.title, active.plugin.locale)} · ${active.hostLabel}`
            : active.plugin.i18n.resolve(active.source.title, active.plugin.locale),
          sourceIcon: active.source.icon,
          ...(active.remote ? { sourceServerId: active.plugin.serverId } : {}),
        },
        item,
      );
      input.onChangeAttachments(togglePluginResourceAttachment(input.attachments, attachment));
      close();
    },
    [active, close, input, items],
  );
  const menuItems = useMemo(
    () =>
      sources.map(({ key, source, plugin, remote, hostLabel }) => {
        const title = plugin.i18n.resolve(source.title, plugin.locale);
        return {
          id: `plugin:${key}`,
          label: remote ? `Attach ${title} from ${hostLabel}` : attachmentSourceMenuLabel(t, title),
          icon: <ThemedSourceIcon icon={source.icon} uniProps={iconColorMapping} />,
          onSelect: () => setActiveKey(key),
        };
      }),
    [setActiveKey, sources, t],
  );
  const newAgentShortcutItems = useMemo(() => {
    const shortcutIds = new Set(
      sources
        .filter(({ source, remote }) => !remote && source.newAgentShortcut === true)
        .map(({ key }) => `plugin:${key}`),
    );
    return menuItems.filter((item) => shortcutIds.has(item.id));
  }, [menuItems, sources]);
  const hostLabel = active?.hostLabel;
  const sourceHostHeader = useMemo(
    () =>
      hostLabel ? (
        <Text testID="plugin-attachment-source-host" numberOfLines={1} style={styles.sourceHost}>
          {hostLabel}
        </Text>
      ) : undefined,
    [hostLabel],
  );
  const remoteConsentDisclosureId = useId();
  const remoteConsentHeader = useMemo(
    () => (
      <Text nativeID={remoteConsentDisclosureId} style={styles.remoteConsent}>
        {REMOTE_CONSENT_DISCLOSURE}
      </Text>
    ),
    [remoteConsentDisclosureId],
  );
  const renderRemoteConsent = useCallback<NonNullable<ComboboxProps["renderOption"]>>(
    ({ option, selected, active: activeOption, onPress }) => (
      <ComboboxItem
        label={option.label}
        selected={selected}
        active={activeOption}
        onPress={onPress}
        accessibilityDescribedBy={remoteConsentDisclosureId}
        accessibilityHint={REMOTE_CONSENT_DISCLOSURE}
      />
    ),
    [remoteConsentDisclosureId],
  );
  if (!active) return { menuItems, newAgentShortcutItems, picker: null };
  if (awaitingRemoteConsent) {
    return {
      menuItems,
      newAgentShortcutItems,
      picker: (
        <Combobox
          options={[
            {
              id: "browse",
              label: `Search ${active.plugin.i18n.resolve(active.source.title, active.plugin.locale)} on ${active.hostLabel}`,
            },
          ]}
          value=""
          onSelect={handleApproveRemote}
          renderOption={renderRemoteConsent}
          keepOpenOnSelect
          title={`Use ${active.hostLabel} as the source?`}
          stickyHeader={remoteConsentHeader}
          open
          onOpenChange={handleOpenChange}
          desktopPlacement="top-start"
          anchorRef={input.anchorRef}
        />
      ),
    };
  }
  return {
    menuItems,
    newAgentShortcutItems,
    picker: (
      <Combobox
        options={options}
        value=""
        onSelect={handleSelect}
        searchable
        searchPlaceholder={active.plugin.i18n.resolve(
          active.source.searchPlaceholder,
          active.plugin.locale,
        )}
        title={active.plugin.i18n.resolve(active.source.pickerTitle, active.plugin.locale)}
        stickyHeader={sourceHostHeader}
        open
        onOpenChange={handleOpenChange}
        onSearchQueryChange={setQuery}
        desktopPlacement="top-start"
        anchorRef={input.anchorRef}
        emptyText={offlineMessage ?? attachmentSearchEmptyText(t, search)}
      />
    ),
  };
}

const styles = StyleSheet.create((theme) => ({
  remoteConsent: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  sourceHost: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
}));
