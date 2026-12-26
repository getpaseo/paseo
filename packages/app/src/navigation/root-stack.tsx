import { Stack } from "expo-router";
import type { ComponentProps, ComponentType, ReactNode } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHosts } from "@/runtime/host-runtime";
import { ThemedStack } from "./themed-stack";

export const ROOT_STACK_SCREEN_OPTIONS = {
  headerShown: false,
  animation: "none" as const,
};

export const COMPACT_DETAIL_OPTIONS = {
  animation: "default" as const,
};

export const COMPACT_SETTINGS_ROOT_OPTIONS = {
  gestureEnabled: false,
} as const;

const ROOT_STACK_NESTED_NAVIGATOR_SCREENS = ["h/[serverId]"] as const;
// Settings owns reactive typography leaves; its scroll and form state survive appearance edits.
const ROOT_STACK_SCREEN_OWNED_APPEARANCE = ["settings/[section]"] as const;

export const PROTECTED_ROOT_SCREENS = [
  "welcome",
  "settings/index",
  "settings/[section]",
  "settings/hosts/index",
  "new",
  "open-project",
  "sessions",
  "schedules",
  "plugins/index",
] as const;

export const UNPROTECTED_ROOT_SCREENS = [
  "h/[serverId]",
  "plugins/hosts/[serverId]/[pluginId]/index",
  "plugins/hosts/[serverId]/[pluginId]/[screenId]",
  "plugins/directory/[owner]/[slug]",
  "settings/device-hosts/[serverId]",
  "settings/hosts/[serverId]/index",
  "settings/hosts/[serverId]/[hostSection]",
  "settings/hosts/[serverId]/plugins/[pluginId]/index",
  "settings/hosts/[serverId]/plugins/[pluginId]/[screenId]",
  "settings/hosts/[serverId]/plugin-directory/[owner]/[slug]",
  "settings/hosts/[serverId]/projects/index",
  "settings/hosts/[serverId]/projects/[projectId]",
  "settings/hosts/[serverId]/providers/[providerId]",
  "settings/hosts/[serverId]/agent-profiles/[profileId]",
  "settings/hosts/[serverId]/new-agent-profile",
] as const;

/** A page opened from a list in Settings or Plugins. */
function isDetailScreen(name: string): boolean {
  if (name === "settings/index" || name === "plugins/index") return false;
  return name.startsWith("settings/") || name.startsWith("plugins/");
}

export function resolveRootStackScreenOptions(
  name: string,
  isCompactLayout: boolean,
  hasHosts = false,
): typeof COMPACT_DETAIL_OPTIONS | typeof COMPACT_SETTINGS_ROOT_OPTIONS | undefined {
  if (!isCompactLayout) return undefined;
  if (name === "settings/index") {
    return hasHosts ? COMPACT_SETTINGS_ROOT_OPTIONS : undefined;
  }
  return isDetailScreen(name) ? COMPACT_DETAIL_OPTIONS : undefined;
}

type RootStackComponent = ComponentType<ComponentProps<typeof ThemedStack>>;
type RootScreenComponent = ComponentType<{
  name: string;
  options?: typeof COMPACT_DETAIL_OPTIONS | typeof COMPACT_SETTINGS_ROOT_OPTIONS;
}>;
type RootProtectedComponent = ComponentType<{ guard: boolean; children?: ReactNode }>;

export function AppRootStack({
  storeReady,
  StackComponent = ThemedStack,
  ScreenComponent = Stack.Screen as RootScreenComponent,
  ProtectedComponent = Stack.Protected as RootProtectedComponent,
}: {
  storeReady: boolean;
  StackComponent?: RootStackComponent;
  ScreenComponent?: RootScreenComponent;
  ProtectedComponent?: RootProtectedComponent;
}) {
  const isCompactLayout = useIsCompactFormFactor();
  const hasHosts = useHosts().length > 0;
  return (
    <StackComponent
      screenOptions={ROOT_STACK_SCREEN_OPTIONS}
      nestedNavigatorScreens={ROOT_STACK_NESTED_NAVIGATOR_SCREENS}
      screenOwnedAppearance={ROOT_STACK_SCREEN_OWNED_APPEARANCE}
    >
      <ScreenComponent name="index" />
      <ProtectedComponent guard={storeReady}>
        {PROTECTED_ROOT_SCREENS.map((name) => (
          <ScreenComponent
            key={name}
            name={name}
            options={resolveRootStackScreenOptions(name, isCompactLayout, hasHosts)}
          />
        ))}
      </ProtectedComponent>
      {UNPROTECTED_ROOT_SCREENS.map((name) => (
        <ScreenComponent
          key={name}
          name={name}
          options={resolveRootStackScreenOptions(name, isCompactLayout, hasHosts)}
        />
      ))}
    </StackComponent>
  );
}
