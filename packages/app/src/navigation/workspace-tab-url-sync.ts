import type { NavigationContainerRefWithCurrent } from "expo-router/react-navigation";

/** Native apps have no address bar; see `workspace-tab-url-sync.web.ts`. */
export function startWorkspaceTabUrlSync(
  _ref: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
): () => void {
  return () => undefined;
}
