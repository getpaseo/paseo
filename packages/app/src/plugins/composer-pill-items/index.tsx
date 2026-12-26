import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginComposerPillItemProps,
  PluginHostProps,
  PluginOpenScreenInput,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { useCallback, useMemo, useState, type ComponentType, type RefObject } from "react";
import type { View } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { MenuRoot } from "@/components/ui/menu";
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
import { useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin, PluginComposerPillItemContribution } from "../types";
import {
  matchesComposerPillSlot,
  sortByComposerPillOrder,
  type ComposerPillOrderSlot,
} from "../composer-pill-order";
import { ComposerPillItemFrameContext, type ComposerPillItemFrame } from "./frame";

export { ComposerPill } from "./kit";

type PopoverContent = ComponentType<PluginComposerPillPopoverProps>;

export interface ComposerPillItemTarget {
  plugin: InstalledPlugin;
  item: PluginComposerPillItemContribution;
}

export function usePluginComposerPillItemTargets(
  serverId: string,
  slot?: ComposerPillOrderSlot,
): readonly ComposerPillItemTarget[] {
  const installed = useInstalledPlugins();
  return useMemo<ComposerPillItemTarget[]>(
    () =>
      sortByComposerPillOrder(
        installed
          .filter((plugin) => plugin.serverId === serverId)
          .flatMap((plugin) =>
            plugin.composerPillItems
              .filter((item) => matchesComposerPillSlot(item.order, slot))
              .map((item) => ({ plugin, item })),
          ),
        ({ item }) => item.order,
      ),
    [installed, serverId, slot],
  );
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
  slot,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  fallbackAnchorRef?: RefObject<View | null>;
  slot?: ComposerPillOrderSlot;
}) {
  const targets = usePluginComposerPillItemTargets(serverId, slot);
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

function ComposerPillItemHost({
  plugin,
  item,
  workspaceId,
  agentId,
  fallbackAnchorRef,
  theme,
}: {
  plugin: InstalledPlugin;
  item: PluginComposerPillItemContribution;
  workspaceId: string;
  agentId: string;
  fallbackAnchorRef?: RefObject<View | null>;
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
    <SurfaceErrorBoundary
      installation={plugin}
      Surface={item.Component}
      renderError={renderNothing}
    >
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

export const ThemedComposerPillItemHost = withUnistyles(ComposerPillItemHost);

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
