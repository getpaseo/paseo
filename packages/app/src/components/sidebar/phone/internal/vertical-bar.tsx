import { memo, useCallback, useMemo, type ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { SidebarDisplayPreferencesMenu } from "@/components/sidebar/display-preferences/menu";
import { useSidebarModelPortalBridge } from "@/components/sidebar/workspaces";
import type { PluginSidebarNavItem, SidebarPlace } from "@/sidebar-nav";
import { useSidebarUsagePortalBridge } from "@/usage";
import {
  useVerticalBarInwardDirection,
  VerticalBarSlot,
  type VerticalBarGroupSpec,
  type VerticalBarTriggerItem,
} from "@/window-layout";
import {
  PhoneCloseButton,
  PhoneHostsButton,
  PhoneMoreButton,
  PhoneNewWorkspaceLauncher,
  PhoneSearchButton,
  PhoneSettingsButton,
  type PhoneMoreActions,
} from "./floating-controls";

function DimmedTrigger({
  dimStyle,
  children,
}: {
  dimStyle: AnimatedStyle<ViewStyle>;
  children: ReactNode;
}) {
  return (
    <Animated.View style={dimStyle} pointerEvents="box-none">
      {children}
    </Animated.View>
  );
}

function SidebarVerticalBarSlot({
  active,
  showDisplayMenu,
  showCloseButton,
  more,
  actions,
  plusButton,
  peerDimStyle,
}: {
  active: boolean;
  showDisplayMenu: boolean;
  showCloseButton: boolean;
  more: SidebarPlace<PluginSidebarNavItem<"footer">>;
  actions: PhoneMoreActions;
  plusButton: ReactNode;
  peerDimStyle: AnimatedStyle<ViewStyle>;
}) {
  const bridgeSidebarModel = useSidebarModelPortalBridge();
  const bridgeSidebarUsage = useSidebarUsagePortalBridge();

  const bottomGroups = useMemo<readonly VerticalBarGroupSpec<ReactNode>[]>(() => {
    const displayHostsTriggers: VerticalBarTriggerItem<ReactNode>[] = [];
    if (showDisplayMenu) {
      displayHostsTriggers.push({
        id: "display-preferences",
        node: (
          <DimmedTrigger dimStyle={peerDimStyle}>
            {bridgeSidebarModel(<SidebarDisplayPreferencesMenu variant="capsule" />)}
          </DimmedTrigger>
        ),
      });
    }
    displayHostsTriggers.push({
      id: "hosts",
      node: (
        <DimmedTrigger dimStyle={peerDimStyle}>
          <PhoneHostsButton
            onAddHost={actions.onAddHost}
            onManageHosts={actions.onManageHosts}
            onOpenHostSettings={actions.onOpenHostSettings}
          />
        </DimmedTrigger>
      ),
    });
    if (showCloseButton) {
      displayHostsTriggers.push({
        id: "close",
        node: (
          <DimmedTrigger dimStyle={peerDimStyle}>
            <PhoneCloseButton onPress={actions.closeSidebar} />
          </DimmedTrigger>
        ),
      });
    }

    return [
      {
        id: "display-hosts",
        chrome: "capsule",
        triggers: displayHostsTriggers,
      },
      {
        id: "utility",
        chrome: "capsule",
        triggers: [
          {
            id: "search",
            node: (
              <DimmedTrigger dimStyle={peerDimStyle}>
                <PhoneSearchButton />
              </DimmedTrigger>
            ),
          },
          {
            id: "settings",
            node: (
              <DimmedTrigger dimStyle={peerDimStyle}>
                <PhoneSettingsButton onPress={actions.onSettings} />
              </DimmedTrigger>
            ),
          },
          {
            id: "more",
            node: (
              <DimmedTrigger dimStyle={peerDimStyle}>
                {bridgeSidebarUsage(<PhoneMoreButton place={more} actions={actions} />)}
              </DimmedTrigger>
            ),
          },
        ],
      },
      {
        id: "launcher",
        chrome: "standalone",
        triggers: [{ id: "new-workspace", node: plusButton }],
      },
    ];
  }, [
    actions,
    bridgeSidebarModel,
    bridgeSidebarUsage,
    more,
    peerDimStyle,
    plusButton,
    showCloseButton,
    showDisplayMenu,
  ]);

  return <VerticalBarSlot active={active} navigation={null} bottomGroups={bottomGroups} />;
}

/**
 * Folded iPhone Duo phone sidebar controls hosted in `VerticalBarSlot`: stacks
 * `[Display, Hosts]`, `[Search, Settings, More]`, and standalone green `FloatingPlusLauncher` `+`
 * from the bottom of the vertical bar while projecting `+`'s scrim and scrub pills inward into
 * `contentArea`.
 */
export const PhoneSidebarVerticalBar = memo(function PhoneSidebarVerticalBar({
  active,
  showDisplayMenu,
  showCloseButton,
  more,
  actions,
  bottomSafeArea,
}: {
  active: boolean;
  showDisplayMenu: boolean;
  showCloseButton: boolean;
  more: SidebarPlace<PluginSidebarNavItem<"footer">>;
  actions: PhoneMoreActions;
  bottomSafeArea: number;
}) {
  const verticalBarDirection = useVerticalBarInwardDirection();

  const renderSlot = useCallback(
    (plusButton: ReactNode, peerDimStyle: AnimatedStyle<ViewStyle>) => (
      <SidebarVerticalBarSlot
        active={active}
        showDisplayMenu={showDisplayMenu}
        showCloseButton={showCloseButton}
        more={more}
        actions={actions}
        plusButton={plusButton}
        peerDimStyle={peerDimStyle}
      />
    ),
    [actions, active, more, showCloseButton, showDisplayMenu],
  );

  return (
    <View style={styles.overlay} pointerEvents="box-none" testID="sidebar-vertical-bar-launcher">
      <PhoneNewWorkspaceLauncher
        bottomSafeArea={bottomSafeArea}
        verticalBarDirection={verticalBarDirection}
        closeSidebar={actions.closeSidebar}
      >
        {renderSlot}
      </PhoneNewWorkspaceLauncher>
    </View>
  );
});

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
});
