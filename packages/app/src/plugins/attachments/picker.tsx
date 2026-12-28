import { useCallback, useEffect, useMemo, useRef, type ReactElement, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PluginAttachmentItem, PluginSerializableIcon } from "@getpaseo/plugin";
import type { PluginAttachmentSourceContribution } from "../types";
import { searchPluginAttachments } from "@getpaseo/plugin/client/host";
import type { UserComposerAttachment } from "@/attachments/types";
import type { AttachmentMenuItem } from "@/composer/input/input";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { useLocalQuery } from "@/data/query";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { PluginIconView } from "../icons";
import { useInstalledPlugins } from "../registry";
import type { InstalledPlugin } from "../types";
import { createPluginResourceAttachment, togglePluginResourceAttachment } from "./model";
import { attachmentSearchEmptyText, attachmentSourceMenuLabel } from "./presentation";

const SEARCH_STALE_TIME_MS = 30_000;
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
}

interface PluginAttachmentPickerInput {
  serverId: string;
  /** The composer's target. An open picker closes when it changes. */
  targetKey: string;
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
): InstalledAttachmentSource[] {
  return plugins
    .filter((plugin) => plugin.serverId === serverId)
    .flatMap((plugin) =>
      plugin.attachmentSources.map((source) => ({
        plugin,
        source,
        key: `${plugin.id}/${source.id}`,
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

export function usePluginAttachmentPicker(
  input: PluginAttachmentPickerInput,
): PluginAttachmentPickerBinding {
  const { t } = useTranslation();
  const plugins = useInstalledPlugins();
  const hosts = useHosts();
  const sources = useMemo(
    () => installedAttachmentSources(plugins, input.serverId),
    [input.serverId, plugins],
  );
  const [activeKey, setActiveKey] = useKeyedState<string | null>(input.targetKey, null);
  const [query, setQuery] = useKeyedState(input.targetKey, "");
  const active = sources.find((candidate) => candidate.key === activeKey) ?? null;
  const trimmedQuery = query.trim();
  const connected = useHostRuntimeIsConnected(input.serverId);
  const search = useLocalQuery(
    {
      queryKey: [
        "plugin-attachment-search",
        input.serverId,
        active?.plugin.id ?? "",
        active?.source.id ?? "",
        trimmedQuery,
      ],
      queryFn: async () => {
        if (!active) throw new Error("Plugin host is offline");
        return searchPluginAttachments(
          active.source,
          (method, rpcInput) => active.plugin.invoke(method, rpcInput),
          trimmedQuery,
        );
      },
      enabled: active !== null,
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
    if (!wasConnected && connected && active !== null && search.error) {
      void search.refetch();
    }
  }, [active, connected, search]);
  const items = search.error
    ? EMPTY_ATTACHMENT_ITEMS
    : (search.data?.items ?? EMPTY_ATTACHMENT_ITEMS);
  const options = useMemo(() => attachmentOptions(items), [items]);
  const close = useCallback(() => {
    setActiveKey(null);
    setQuery("");
  }, [setActiveKey, setQuery]);
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) close();
    },
    [close],
  );
  const handleSelect = useCallback(
    (itemId: string) => {
      if (!active) return;
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) return;
      const attachment = createPluginResourceAttachment(
        {
          pluginId: active.plugin.id,
          sourceId: active.source.id,
          sourceTitle: active.plugin.i18n.resolve(active.source.title, active.plugin.locale),
          sourceIcon: active.source.icon,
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
      sources.map(({ key, source, plugin }) => ({
        id: `plugin:${key}`,
        label: attachmentSourceMenuLabel(t, plugin.i18n.resolve(source.title, plugin.locale)),
        icon: <ThemedSourceIcon icon={source.icon} uniProps={iconColorMapping} />,
        onSelect: () => setActiveKey(key),
      })),
    [setActiveKey, sources, t],
  );
  const newAgentShortcutItems = useMemo(() => {
    const shortcutIds = new Set(
      sources
        .filter(({ source }) => source.newAgentShortcut === true)
        .map(({ key }) => `plugin:${key}`),
    );
    return menuItems.filter((item) => shortcutIds.has(item.id));
  }, [menuItems, sources]);
  const hostLabel = hosts.find((host) => host.serverId === active?.plugin.serverId)?.label;
  const sourceHostHeader = useMemo(
    () =>
      hostLabel ? (
        <Text testID="plugin-attachment-source-host" numberOfLines={1} style={styles.sourceHost}>
          {hostLabel}
        </Text>
      ) : undefined,
    [hostLabel],
  );
  if (!active) return { menuItems, newAgentShortcutItems, picker: null };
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
        emptyText={attachmentSearchEmptyText(t, search)}
      />
    ),
  };
}

const styles = StyleSheet.create((theme) => ({
  sourceHost: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
}));
