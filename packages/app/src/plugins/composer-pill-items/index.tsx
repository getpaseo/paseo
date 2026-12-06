import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginComposerPillItemProps,
  PluginHostProps,
  PluginOpenScreenInput,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { router } from "expo-router";
import { useCallback, useMemo, useState, type ComponentType, type RefObject } from "react";
import type { View } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { MenuRoot } from "@/components/ui/menu";
import { pluginScreensHostKey, rememberPluginContributionHost } from "../contribution-host";
import { usePluginHostNavigation } from "../host-navigation";
import { closingOnNavigate } from "../host-navigation-model";
import { pluginThemeMapping, renderNothing, usePluginItemHost } from "../item-host";
import {
  PluginEnvironmentProvider,
  PluginPopoverContent,
  PluginPopoverSurface,
  usePluginPopoverAnchor,
  type PluginEnvironment,
} from "../popover";
import { useInstalledPlugins } from "../registry";
import { buildPluginSurfaceRoute } from "../routes";
import { parsePluginOpenScreenInput } from "../surface-contribution";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import type { InstalledPlugin, PluginComposerPillItemContribution } from "../types";
import { ComposerPillItemFrameContext, type ComposerPillItemFrame } from "./frame";

export { ComposerPill } from "./kit";

type PopoverContent = ComponentType<PluginComposerPillPopoverProps>;

interface ComposerPillItemTarget {
  plugin: InstalledPlugin;
  item: PluginComposerPillItemContribution;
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
        .flatMap((plugin) => plugin.composerPillItems.map((item) => ({ plugin, item }))),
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
      const { screenId, params } = parsePluginOpenScreenInput(plugin, input);
      rememberPluginContributionHost(pluginScreensHostKey(plugin.id), plugin.serverId);
      showPopover(null);
      router.push(
        buildPluginSurfaceRoute(
          plugin.serverId,
          plugin.id,
          { kind: "surface", id: screenId },
          params,
        ),
      );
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
  const hostNavigation = usePluginHostNavigation(plugin.serverId);
  const navigation = useMemo(
    () => closingOnNavigate(hostNavigation, close),
    [close, hostNavigation],
  );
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
    () => ({ ...hostProps, workspaceId, agentId, openScreen, openPopover }),
    [agentId, hostProps, openPopover, openScreen, workspaceId],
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
            <PluginEnvironmentProvider environment={environment}>
              <PluginPopoverContent>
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
          </SurfaceErrorBoundary>
        </PluginPopoverSurface>
      ) : null}
    </ComposerPillItemFrameContext.Provider>
  );
}
