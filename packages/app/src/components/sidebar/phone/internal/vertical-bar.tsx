import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import X from "lucide-react-native/icons/x";
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View, type ViewStyle } from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarDisplayPreferencesMenu } from "@/components/sidebar/display-preferences/menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import { useOpenNewWorkspace } from "@/components/sidebar/sidebar-nav-rows";
import { SidebarModelStoresBridge, useSidebarModelStores } from "@/components/sidebar/workspaces";
import {
  useIconButtonChromeGlyphSize,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  type PluginSidebarNavItem,
  type SidebarPlace,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import { SidebarUsageOpenerBridge, useOpenSidebarUsage } from "@/usage";
import {
  VerticalBarSlot,
  type VerticalBarGroupSpec,
  type VerticalBarTriggerItem,
} from "@/window-layout";
import { FloatingPlusLauncher } from "./floating-plus-launcher";
import { PhoneMoreSheet, type PhoneMoreActions } from "./more-sheet";

const ThemedSearch = withUnistyles(builtinSidebarNavIcon("search"));
const ThemedServer = withUnistyles(Server);
const ThemedSettings = withUnistyles(Settings);
const ThemedX = withUnistyles(X);

export function PhoneHostsButton({
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: Pick<PhoneMoreActions, "onAddHost" | "onManageHosts" | "onOpenHostSettings">) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  const hostsLabel = t("sidebar.actions.hosts");
  const openHosts = useCallback(() => setOpen(true), []);

  return (
    <SidebarHostPicker
      label={hostsLabel}
      open={open}
      onOpenChange={setOpen}
      anchorRef={triggerRef}
      onAddHost={onAddHost}
      onManageHosts={onManageHosts}
      onOpenHostSettings={onOpenHostSettings}
    >
      <View ref={triggerRef} collapsable={false}>
        <ToolbarButton
          size="floating"
          compact
          label={hostsLabel}
          onPress={openHosts}
          testID="sidebar-hosts-trigger"
        >
          <ThemedServer size={glyphSize} uniProps={foregroundIconColorMapping} />
        </ToolbarButton>
      </View>
    </SidebarHostPicker>
  );
}

export function PhoneCloseButton({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  return (
    <ToolbarButton
      size="floating"
      compact
      label={t("sidebar.actions.closeSidebar")}
      onPress={onPress}
      testID="sidebar-close"
      nativeID="sidebar-close"
    >
      <ThemedX size={glyphSize} uniProps={foregroundIconColorMapping} />
    </ToolbarButton>
  );
}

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
  const { t } = useTranslation();
  const sidebarModelStores = useSidebarModelStores();
  const openUsage = useOpenSidebarUsage();
  const panelPresented = usePanelStore(
    (state) => selectPresentedMobilePanel(state) === "agent-list",
  );
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const openSearch = useCallback(() => setCommandCenterOpen(true), [setCommandCenterOpen]);
  const capsuleButtonStyle = useIconButtonChromeStyle({ size: "floating", compact: true });
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);

  const bottomGroups = useMemo<readonly VerticalBarGroupSpec<ReactNode>[]>(() => {
    const displayHostsTriggers: VerticalBarTriggerItem<ReactNode>[] = [];
    if (showDisplayMenu) {
      displayHostsTriggers.push({
        id: "display-preferences",
        node: (
          <DimmedTrigger dimStyle={peerDimStyle}>
            <SidebarModelStoresBridge stores={sidebarModelStores}>
              <SidebarDisplayPreferencesMenu variant="capsule" />
            </SidebarModelStoresBridge>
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
                <ToolbarButton
                  size="floating"
                  compact
                  label={t(builtinSidebarNavLabelKey("search"))}
                  onPress={openSearch}
                  testID="sidebar-search"
                >
                  <ThemedSearch size={glyphSize} uniProps={foregroundIconColorMapping} />
                </ToolbarButton>
              </DimmedTrigger>
            ),
          },
          {
            id: "settings",
            node: (
              <DimmedTrigger dimStyle={peerDimStyle}>
                <ToolbarButton
                  size="floating"
                  compact
                  label={t("sidebar.actions.settings")}
                  onPress={actions.onSettings}
                  testID="sidebar-settings"
                >
                  <ThemedSettings size={glyphSize} uniProps={foregroundIconColorMapping} />
                </ToolbarButton>
              </DimmedTrigger>
            ),
          },
          {
            id: "more",
            node: (
              <DimmedTrigger dimStyle={peerDimStyle}>
                <SidebarUsageOpenerBridge openUsage={openUsage}>
                  <PhoneMoreSheet
                    place={more}
                    actions={actions}
                    triggerStyle={capsuleButtonStyle}
                    glyphSize={glyphSize}
                  />
                </SidebarUsageOpenerBridge>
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
    capsuleButtonStyle,
    glyphSize,
    more,
    openSearch,
    openUsage,
    peerDimStyle,
    plusButton,
    showCloseButton,
    showDisplayMenu,
    sidebarModelStores,
    t,
  ]);

  return (
    <VerticalBarSlot
      active={active && panelPresented}
      navigation={null}
      bottomGroups={bottomGroups}
    />
  );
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
  const { t } = useTranslation();
  const openNewWorkspace = useOpenNewWorkspace(actions.closeSidebar);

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
      <FloatingPlusLauncher
        bottomSafeArea={bottomSafeArea}
        inVerticalBar
        accessibilityLabel={t(builtinSidebarNavLabelKey("new-workspace"))}
        onTapNewWorkspace={openNewWorkspace}
        onBeforeNavigate={actions.closeSidebar}
      >
        {renderSlot}
      </FloatingPlusLauncher>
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
