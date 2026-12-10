import { Stack } from "expo-router";
import type { ComponentProps, ComponentType, ReactNode } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHasSettingsSidebarVisit } from "@/navigation/settings-presentation/sidebar-workspace";
import { ThemedStack } from "./themed-stack";

export const ROOT_STACK_SCREEN_OPTIONS = {
  headerShown: false,
  animation: "none" as const,
};

export const COMPACT_SETTINGS_DETAIL_OPTIONS = {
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
] as const;

export const UNPROTECTED_ROOT_SCREENS = [
  "h/[serverId]",
  "settings/device-hosts/[serverId]",
  "settings/hosts/[serverId]/index",
  "settings/hosts/[serverId]/[hostSection]",
  "settings/hosts/[serverId]/plugins/[pluginId]/index",
  "settings/hosts/[serverId]/plugins/[pluginId]/[screenId]",
  "settings/hosts/[serverId]/plugin-directory/[owner]/[slug]",
  "settings/hosts/[serverId]/projects/index",
  "settings/hosts/[serverId]/projects/[projectId]",
  "settings/hosts/[serverId]/providers/[providerId]",
] as const;

function isSettingsDetailScreen(name: string): boolean {
  return name.startsWith("settings/") && name !== "settings/index";
}

export function resolveRootStackScreenOptions(
  name: string,
  isCompactLayout: boolean,
  hasSettingsSidebarVisit = false,
): typeof COMPACT_SETTINGS_DETAIL_OPTIONS | typeof COMPACT_SETTINGS_ROOT_OPTIONS | undefined {
  if (!isCompactLayout) return undefined;
  if (name === "settings/index") {
    return hasSettingsSidebarVisit ? COMPACT_SETTINGS_ROOT_OPTIONS : undefined;
  }
  return isSettingsDetailScreen(name) ? COMPACT_SETTINGS_DETAIL_OPTIONS : undefined;
}

type RootStackComponent = ComponentType<ComponentProps<typeof ThemedStack>>;
type RootScreenComponent = ComponentType<{
  name: string;
  options?: typeof COMPACT_SETTINGS_DETAIL_OPTIONS | typeof COMPACT_SETTINGS_ROOT_OPTIONS;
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
  const hasSettingsSidebarVisit = useHasSettingsSidebarVisit();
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
            options={resolveRootStackScreenOptions(name, isCompactLayout, hasSettingsSidebarVisit)}
          />
        ))}
      </ProtectedComponent>
      {UNPROTECTED_ROOT_SCREENS.map((name) => (
        <ScreenComponent
          key={name}
          name={name}
          options={resolveRootStackScreenOptions(name, isCompactLayout, hasSettingsSidebarVisit)}
        />
      ))}
    </StackComponent>
  );
}
