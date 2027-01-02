import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginComposerPillItemProps,
  PluginHostProps,
  PluginOpenScreenInput,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import {
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import type { View } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { MenuRoot } from "@/components/ui/menu";
import { useAppSettings } from "@/hooks/use-settings";
import { PluginMarkdownSurface } from "../markdown-surface";
import { usePluginHostNavigation } from "../host-navigation";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import { openPluginScreen } from "../navigation";
import {
  PluginEnvironmentProvider,
  PluginPopoverContent,
  PluginPopoverSurface,
  usePluginPopoverAnchor,
  type PluginEnvironment,
} from "../popover";
import { pluginRegistry, useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin, PluginComposerPillItemContribution } from "../types";
import { ComposerPillItemFrameContext, type ComposerPillItemFrame } from "./frame";
import {
  isPlainComposerPillItem,
  mountsComposerPillItem,
  resolveSubagentsPill,
  type ComposerPillItemTarget,
} from "./replacement";

export { ComposerPill } from "./kit";
export { SubagentsPillPicker } from "./picker";

type PopoverContent = ComponentType<PluginComposerPillPopoverProps>;

/**
 * Lightweight presence check for the plugin items the pill row mounts on one host:
 * `PluginComposerPillItems` and the item picked for `PluginSubagentsPillSlot`.
 */
export function useHasPluginComposerPillItems(serverId: string): boolean {
  const subagentsPill = useAppSettings().settings.subagentsPill;
  const getSnapshot = useCallback(
    () => mountsComposerPillItem(pluginRegistry.getSnapshot(), serverId, subagentsPill),
    [serverId, subagentsPill],
  );
  return useSyncExternalStore(pluginRegistry.subscribe, getSnapshot, getSnapshot);
}

/**
 * Declarative composer pill items for one visible agent tab. Each item mounts behind its own error
 * boundary and plugin environment with no wrapper views, so returning `null` leaves no gap.
 */
export function PluginComposerPillItems({
  serverId,
  workspaceId,
  agentId,
  fallbackAnchorRef,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  fallbackAnchorRef?: RefObject<View | null>;
}) {
  const installed = useInstalledPlugins();
  const targets = useMemo<ComposerPillItemTarget[]>(
    () =>
      installed
        .filter((plugin) => plugin.serverId === serverId)
        .flatMap((plugin) =>
          plugin.composerPillItems
            .filter(isPlainComposerPillItem)
            .map((item) => ({ plugin, item })),
        ),
    [installed, serverId],
  );
  return targets.map(({ plugin, item }) => (
    <ThemedComposerPillItemHost
      key={`${plugin.id}/${item.id}:${workspaceId}:${agentId}`}
      plugin={plugin}
      item={item}
      workspaceId={workspaceId}
      agentId={agentId}
      fallbackAnchorRef={fallbackAnchorRef}
      uniProps={pluginThemeMapping}
    />
  ));
}

/**
 * The subagents slot of the composer pill row: the plugin item picked in Settings to replace
 * Paseo's subagents pill, else `children` (Paseo's own). Fails open: when the pick isn't installed
 * or enabled on this host, or the item throws while rendering, `children` render instead, so the
 * slot is never empty because of a plugin.
 */
export function PluginSubagentsPillSlot({
  serverId,
  workspaceId,
  agentId,
  fallbackAnchorRef,
  children: fallback,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  fallbackAnchorRef?: RefObject<View | null>;
  /** Paseo's own pill. */
  children: ReactNode;
}) {
  const installed = useInstalledPlugins();
  const choice = useAppSettings().settings.subagentsPill;
  const target = useMemo(
    () => resolveSubagentsPill(installed, serverId, choice),
    [choice, installed, serverId],
  );
  const renderFallback = useCallback(() => fallback, [fallback]);
  if (!target) return fallback;
  return (
    <ThemedComposerPillItemHost
      key={`${target.plugin.id}/${target.item.id}:${workspaceId}:${agentId}`}
      plugin={target.plugin}
      item={target.item}
      workspaceId={workspaceId}
      agentId={agentId}
      fallbackAnchorRef={fallbackAnchorRef}
      renderError={renderFallback}
      uniProps={pluginThemeMapping}
    />
  );
}

function ComposerPillItemHost({
  plugin,
  item,
  workspaceId,
  agentId,
  fallbackAnchorRef,
  renderError = renderNothing,
  theme,
}: {
  plugin: InstalledPlugin;
  item: PluginComposerPillItemContribution;
  workspaceId: string;
  agentId: string;
  fallbackAnchorRef?: RefObject<View | null>;
  /** What the item's place shows once it throws. Nothing by default. */
  renderError?: (error: string) => ReactNode;
  theme: PluginTheme;
}) {
  const { environment, props: hostProps } = usePluginItemHost(plugin, theme);
  // The content outlives `open` so the surface can play its exit and native sheet teardown.
  const [popover, setPopover] = useState<PopoverContent | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);

  const showPopover = useCallback((content: PopoverContent | null) => {
    // A function passed to a state setter is an updater, so wrap the component.
    if (content) setPopover(() => content);
    setPopoverOpen(content !== null);
  }, []);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) setPopoverOpen(false);
  }, []);

  return (
    <SurfaceErrorBoundary installation={plugin} Surface={item.Component} renderError={renderError}>
      <PluginEnvironmentProvider environment={environment}>
        <MenuRoot compactMode="sheet" open={popoverOpen} onOpenChange={handleOpenChange}>
          <ComposerPillItemContent
            plugin={plugin}
            item={item}
            workspaceId={workspaceId}
            agentId={agentId}
            fallbackAnchorRef={fallbackAnchorRef}
            hostProps={hostProps}
            environment={environment}
            popover={popover}
            popoverOpen={popoverOpen}
            showPopover={showPopover}
          />
        </MenuRoot>
      </PluginEnvironmentProvider>
    </SurfaceErrorBoundary>
  );
}

const ThemedComposerPillItemHost = withUnistyles(ComposerPillItemHost);

function ComposerPillItemContent({
  plugin,
  item,
  workspaceId,
  agentId,
  fallbackAnchorRef,
  hostProps,
  environment,
  popover,
  popoverOpen,
  showPopover,
}: {
  plugin: InstalledPlugin;
  item: PluginComposerPillItemContribution;
  workspaceId: string;
  agentId: string;
  fallbackAnchorRef?: RefObject<View | null>;
  hostProps: PluginHostProps;
  environment: PluginEnvironment;
  popover: PopoverContent | null;
  popoverOpen: boolean;
  showPopover: (content: PopoverContent | null) => void;
}) {
  const { triggerRef, anchorTo, offerAnchor, releaseAnchor, anchorToFallback } =
    usePluginPopoverAnchor("PluginComposerPillItem");
  const title = plugin.i18n.resolve(item.title, plugin.locale);
  const testID = `plugin-composer-pill-${plugin.id}-${item.id}`;

  const openScreen = useCallback(
    (input: PluginOpenScreenInput) => {
      openPluginScreen({
        plugin,
        screen: input,
        beforeNavigate: () => showPopover(null),
      });
    },
    [plugin, showPopover],
  );

  const openPopover = useCallback(
    (Content: PopoverContent) => {
      if (fallbackAnchorRef) anchorToFallback(fallbackAnchorRef);
      showPopover(Content);
    },
    [anchorToFallback, fallbackAnchorRef, showPopover],
  );

  const close = useCallback(() => showPopover(null), [showPopover]);
  const navigation = usePluginHostNavigation(plugin.serverId, { onNavigate: close });
  const isAnchoredTo = useCallback(
    (node: View | null) => triggerRef.current === node,
    [triggerRef],
  );

  const frame = useMemo<ComposerPillItemFrame>(
    () => ({
      title,
      testID,
      popoverOpen,
      isAnchoredTo,
      anchorTo,
      offerAnchor,
      releaseAnchor,
    }),
    [anchorTo, isAnchoredTo, offerAnchor, popoverOpen, releaseAnchor, testID, title],
  );

  const itemProps = useMemo<PluginComposerPillItemProps>(
    () => ({ ...hostProps, navigation, workspaceId, agentId, openScreen, openPopover }),
    [agentId, hostProps, navigation, openPopover, openScreen, workspaceId],
  );

  const Item = item.Component;
  const Popover = popover;

  return (
    <ComposerPillItemFrameContext.Provider value={frame}>
      <Item {...itemProps} />
      {Popover ? (
        <PluginPopoverSurface
          sheetTitle={title}
          side="top"
          align="start"
          offset={12}
          testID={`${testID}-popover`}
        >
          <SurfaceErrorBoundary installation={plugin} Surface={Popover}>
            <PluginMarkdownSurface
              serverId={plugin.serverId}
              workspaceId={workspaceId}
              agentId={agentId}
            >
              <PluginEnvironmentProvider environment={environment}>
                <PluginPopoverContent leave={close}>
                  <Popover
                    {...hostProps}
                    navigation={navigation}
                    workspaceId={workspaceId}
                    agentId={agentId}
                    close={close}
                    openScreen={openScreen}
                  />
                </PluginPopoverContent>
              </PluginEnvironmentProvider>
            </PluginMarkdownSurface>
          </SurfaceErrorBoundary>
        </PluginPopoverSurface>
      ) : null}
    </ComposerPillItemFrameContext.Provider>
  );
}
