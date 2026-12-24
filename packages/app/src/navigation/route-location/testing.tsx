import { useLayoutEffect, useMemo, type ReactElement, type ReactNode } from "react";
import { LocalRouteParamsContext } from "expo-router/build/Route";
import {
  BaseNavigationContainer,
  createNavigationContainerRef,
  createNavigatorFactory,
  NavigationIndependentTree,
  StackRouter,
  useNavigationBuilder,
  type NavigationContainerRefWithCurrent,
  type ParamListBase,
  type StackNavigationState,
  type StackRouterOptions,
} from "expo-router/react-navigation";
import { registerWorkspaceRouteNavigationRef } from "@/navigation/workspace-route-navigation";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import {
  encodeWorkspaceIdForPathSegment,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";
import { RouteLocationProvider } from "./index";

export const EMPTY_LOCAL_PARAMS: Record<string, string | string[]> = Object.freeze({});

/**
 * Real StackRouter-backed navigator (zero mocked routers) whose scenes wrap children in
 * Expo Router's `LocalRouteParamsContext` just like `BaseRoute` does in production.
 */
export function RealStackNavigator({
  initialRouteName,
  children,
}: {
  initialRouteName?: string;
  children: ReactNode;
}) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    Record<string, never>,
    Record<string, never>,
    Record<string, never>
  >(StackRouter, {
    initialRouteName,
    children,
  });

  return (
    <NavigationContent>
      {state.routes.map((route) => {
        const descriptor = descriptors[route.key];
        const paramsValue =
          (route.params as Record<string, string | string[]> | undefined) ?? EMPTY_LOCAL_PARAMS;
        return (
          <LocalRouteParamsContext.Provider key={route.key} value={paramsValue}>
            {descriptor.render()}
          </LocalRouteParamsContext.Provider>
        );
      })}
    </NavigationContent>
  );
}

export const createRealStack = createNavigatorFactory(RealStackNavigator);

const SharedRootStack = createRealStack();
const SharedHostStack = createRealStack();

function EmptyScreen() {
  return null;
}

function SharedHostScreen() {
  return (
    <SharedHostStack.Navigator initialRouteName="workspace/[workspaceId]/index">
      <SharedHostStack.Screen name="workspace/[workspaceId]/index" component={EmptyScreen} />
      <SharedHostStack.Screen name="index" component={EmptyScreen} />
    </SharedHostStack.Navigator>
  );
}

export function createInitialHostWorkspaceState(serverId: string, workspaceId: string) {
  return {
    index: 0,
    routes: [
      {
        name: "h/[serverId]",
        params: {
          serverId,
          screen: "workspace/[workspaceId]/index",
          params: {
            serverId,
            workspaceId: encodeWorkspaceIdForPathSegment(workspaceId),
          },
        },
      },
    ],
  };
}

export function createInitialNavigationStateFromPathname(pathname: string) {
  const workspace = parseHostWorkspaceRouteFromPathname(pathname);
  if (workspace) {
    return createInitialHostWorkspaceState(workspace.serverId, workspace.workspaceId);
  }
  const routeName = pathname === "/" ? "index" : pathname.replace(/^\/+/, "");
  return {
    index: 1,
    routes: [
      {
        name: "h/[serverId]",
        params: {},
      },
      {
        name: routeName,
      },
    ],
  };
}

function SharedRefBridge({
  navigationRef,
}: {
  navigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;
}) {
  useLayoutEffect(() => registerWorkspaceRouteNavigationRef(navigationRef), [navigationRef]);
  return null;
}

function SharedRootScreens() {
  return (
    <SharedRootStack.Navigator initialRouteName="h/[serverId]">
      <SharedRootStack.Screen name="index" component={EmptyScreen} />
      <SharedRootStack.Screen name="h/[serverId]" component={SharedHostScreen} />
      <SharedRootStack.Screen name="settings/[section]" component={EmptyScreen} />
      <SharedRootStack.Screen name="new" component={EmptyScreen} />
      <SharedRootStack.Screen name="schedules" component={EmptyScreen} />
    </SharedRootStack.Navigator>
  );
}

/**
 * Real `BaseNavigationContainer` + nested `StackRouter` test wrapper that wires
 * `RouteLocationProvider` and `registerWorkspaceRouteNavigationRef`.
 * React Navigation's `StackRouter` itself decides which `REPLACE_PARAMS` / `POP_TO` actions apply.
 */
export function TestNavigationRouter({
  initialPathname = "/",
  onCommitActiveWorkspace,
  children,
}: {
  initialPathname?: string;
  onCommitActiveWorkspace?: (selection: ActiveWorkspaceSelection) => void;
  children: ReactNode;
}): ReactElement {
  const navigationRef = useMemo(
    () =>
      createNavigationContainerRef<ParamListBase>() as unknown as NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
    [],
  );
  const initialState = useMemo(
    () => createInitialNavigationStateFromPathname(initialPathname),
    [initialPathname],
  );

  return (
    <NavigationIndependentTree>
      <BaseNavigationContainer ref={navigationRef as never} initialState={initialState as never}>
        <RouteLocationProvider onCommitActiveWorkspace={onCommitActiveWorkspace}>
          <SharedRefBridge navigationRef={navigationRef} />
          {children}
          <SharedRootScreens />
        </RouteLocationProvider>
      </BaseNavigationContainer>
    </NavigationIndependentTree>
  );
}
