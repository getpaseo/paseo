import {
  createContext,
  useCallback,
  useSyncExternalStore,
  useContext,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  BackHandler,
  Keyboard,
  StyleSheet as RNStyleSheet,
  View,
  type StyleProp,
  type TextStyle,
} from "react-native";
// This non-editable, non-focusable label needs the native text prop on the UI thread.
// oxlint-disable-next-line no-restricted-imports
import { TextInput } from "react-native";
import Animated, {
  createAnimatedComponent,
  useSharedValue,
  useAnimatedProps,
  useAnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";
import { runOnUISync, scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useNavigationContainerRef } from "expo-router";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingState } from "@/components/ui/loading-state";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import {
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace, selectWorkspaceExists } from "@/stores/session-store-hooks/selectors";
import {
  collectAllTabs,
  useWorkspaceLayoutStore,
  selectExplorerSidebarPaneId,
} from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { createWorkspaceAgentVisibilitySelector } from "@/workspace-tabs/agent-visibility";
import { selectVisibleAgentIds } from "@/screens/workspace/visible-agent-ids";
import { SettledPanelContext } from "./settled-panel";
import { subscribeMobilePanelSelection } from "./selection";
import { createWorkspaceSwitch } from "./workspace-switch";

function prepareHistory(destination: ActiveWorkspaceSelection) {
  const sessions = useSessionStore.getState();
  const sync = sessions.sessions[destination.serverId]?.viewedTimelineSync;
  const key = buildWorkspaceTabPersistenceKey(destination);
  const state = useWorkspaceLayoutStore.getState();
  const layout = key ? state.layoutByWorkspace[key] : null;
  const ids =
    layout && key
      ? selectVisibleAgentIds({
          layout,
          tabs: collectAllTabs(layout.root),
          routeFocused: true,
          focusedPaneOnly: true,
          explorerPaneId: selectExplorerSidebarPaneId(state, key),
          explorerVisible: false,
        })
      : Array.from(
          createWorkspaceAgentVisibilitySelector(destination)(sessions).autoOpenAgentIds,
        ).slice(0, 1);
  // Share the replica's in-flight read with the destination until its own visibility takes over.
  const owner = "mobile-switch:" + key;
  sync?.replaceVisibleAgentIds(owner, ids);
  return () => sync?.replaceVisibleAgentIds(owner, []);
}

function createController(title: SharedValue<string | null>) {
  const controller = createWorkspaceSwitch({
    present(next) {
      runOnUISync((value: string | null) => {
        "worklet";
        title.value = value;
      }, next);
    },
    prepare: prepareHistory,
    exists: ({ serverId, workspaceId }) =>
      selectWorkspaceExists(useSessionStore.getState(), serverId, workspaceId),
    navigate: ({ serverId, workspaceId }) => navigateToWorkspace({ serverId, workspaceId }),
  });
  return { ...controller, title };
}
const SwitchContext = createContext<ReturnType<typeof createController> | null>(null);
export function useWorkspaceSwitch() {
  const controller = useContext(SwitchContext);
  const settled = useContext(SettledPanelContext);
  return (destination: ActiveWorkspaceSelection) => {
    const current = getFocusedWorkspaceSelection();
    if (!controller || !current || settled.getState().target !== "agent-list") return false;
    Keyboard.dismiss();
    function close() {
      usePanelStore.getState().closeWorkspaceSidebar();
      return usePanelStore.getState().mobilePanel.revision;
    }
    if (
      current.serverId === destination.serverId &&
      current.workspaceId === destination.workspaceId
    ) {
      controller.cancel();
      close();
      return true;
    }
    const workspace = selectWorkspace(
      useSessionStore.getState(),
      destination.serverId,
      destination.workspaceId,
    );
    if (!workspace) {
      controller.cancel();
      close();
      return true;
    }
    controller.begin(
      {
        serverId: destination.serverId,
        workspaceId: destination.workspaceId,
        name: workspace.name,
      },
      close,
    );
    controller.settle(settled.getState());
    return true;
  };
}
export function WorkspaceSwitchProvider({ children }: { children: ReactNode }) {
  const title = useSharedValue<string | null>(null);
  const [controller] = useState(() => createController(title));
  const settled = useContext(SettledPanelContext);
  const navigation = useNavigationContainerRef();
  useLayoutEffect(() => {
    const stopSelection = subscribeMobilePanelSelection(controller.select);
    const stopSettlement = settled.subscribe(controller.settle);
    const stopAction = navigation.addListener("__unsafe_action__", ({ data }) =>
      controller.routeAction(data.noop),
    );
    const stopRoute = navigation.addListener("state", () => {
      const pending = controller.getSnapshot();
      if (!pending) return;
      const focused = getFocusedWorkspaceSelection();
      if (focused?.serverId !== pending.serverId || focused.workspaceId !== pending.workspaceId) {
        controller.cancel();
        return;
      }
    });
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!controller.getSnapshot()) return false;
      controller.cancel();
      return true;
    });
    return () => {
      stopSelection();
      stopSettlement();
      stopAction();
      stopRoute();
      back.remove();
      controller.cancel();
    };
  }, [controller, settled, navigation]);
  return <SwitchContext value={controller}>{children}</SwitchContext>;
}
// A retained root can have identical bounds in both workspaces. Mount a fresh
// layout target for this switch, even when the destination is a loading gate.
export function WorkspaceSwitchLayout({ serverId, workspaceId }: ActiveWorkspaceSelection) {
  const controller = useContext(SwitchContext);
  return controller ? (
    <DestinationMarker controller={controller} serverId={serverId} workspaceId={workspaceId} />
  ) : null;
}
function DestinationMarker({
  controller,
  serverId,
  workspaceId,
}: ActiveWorkspaceSelection & { controller: ReturnType<typeof createController> }) {
  const pending = useSyncExternalStore(
    controller.subscribe,
    controller.getOpening,
    controller.getOpening,
  );
  const onLayout = useCallback(() => {
    if (!pending) return;
    const handoff = () => controller.laidOut(pending);
    // Android can dispatch layout before the indicator has painted an arc.
    scheduleOnUI(() => {
      "worklet";
      requestAnimationFrame(() => scheduleOnRN(handoff));
    });
  }, [controller, pending]);
  if (!pending || pending.serverId !== serverId || pending.workspaceId !== workspaceId) return null;
  return (
    <View
      key={pending.token}
      collapsable={false}
      pointerEvents="none"
      style={rnStyles.marker}
      onLayout={onLayout}
    />
  );
}
export function WorkspaceSwitchDeck({ children }: { children: ReactNode }) {
  const controller = useContext(SwitchContext);
  if (!controller) return children;
  return <SwitchDeck controller={controller}>{children}</SwitchDeck>;
}
// A read-only native text field lets the UI thread paint the label before the
// first exposed pixel, without committing the workspace tree.
const AnimatedTitle = createAnimatedComponent(TextInput);
function TitleField({
  textStyle,
  ...props
}: ComponentProps<typeof AnimatedTitle> & { textStyle?: StyleProp<TextStyle> }) {
  return <AnimatedTitle {...props} style={textStyle} />;
}
const ThemedTitle = withUnistyles(TitleField, (theme) => ({
  textStyle: {
    paddingHorizontal: 0,
    paddingVertical: theme.spacing[4],
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
}));
function SwitchDeck({
  controller: { title },
  children,
}: {
  controller: ReturnType<typeof createController>;
  children: ReactNode;
}) {
  const { top } = useSafeAreaInsets();
  const deckProps = useAnimatedProps(() => ({
    pointerEvents: title.value !== null ? ("none" as const) : ("auto" as const),
    accessibilityElementsHidden: title.value !== null,
    importantForAccessibility:
      title.value !== null ? ("no-hide-descendants" as const) : ("auto" as const),
  }));
  const coverStyle = useAnimatedStyle(() => ({
    opacity: title.value !== null ? 1 : 0,
    pointerEvents: title.value !== null ? ("auto" as const) : ("none" as const),
  }));
  const coverProps = useAnimatedProps(() => ({
    accessibilityViewIsModal: title.value !== null,
    accessibilityElementsHidden: title.value === null,
    importantForAccessibility:
      title.value === null ? ("no-hide-descendants" as const) : ("auto" as const),
  }));
  const label = useAnimatedProps(() => ({
    text: title.value ?? "",
    accessibilityLabel: title.value ?? "",
  }));
  // Keep Animated.View hosts on plain RN styles; Unistyles-generated styles on
  // Reanimated nodes can crash when both mutate the same Fabric node on theme change.
  return (
    <>
      <Animated.View style={rnStyles.deck} animatedProps={deckProps} collapsable={false}>
        {children}
      </Animated.View>
      <Animated.View
        animatedProps={coverProps}
        style={[rnStyles.cover, coverStyle]}
        collapsable={false}
      >
        <View style={styles.coverSurface}>
          <View style={[styles.titleSlot, { top }]}>
            <ThemedTitle
              editable={false}
              focusable={false}
              pointerEvents="none"
              underlineColorAndroid="transparent"
              animatedProps={label}
              accessibilityRole="header"
              accessibilityLiveRegion="polite"
            />
          </View>
          <LoadingState />
        </View>
      </Animated.View>
    </>
  );
}
const rnStyles = RNStyleSheet.create({
  marker: { position: "absolute", width: 1, height: 1 },
  deck: { flex: 1 },
  cover: {
    ...RNStyleSheet.absoluteFill,
  },
});
const styles = StyleSheet.create((theme) => ({
  coverSurface: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  titleSlot: {
    position: "absolute",
    left: theme.spacing[16],
    right: theme.spacing[4],
  },
}));
