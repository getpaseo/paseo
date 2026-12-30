import { Stack } from "expo-router";
import {
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useCallback,
  useMemo,
} from "react";
import { withUnistyles } from "react-native-unistyles";
import { AppearanceStyleBoundary } from "@/components/appearance-style-boundary";
import { CenterSlot } from "@/shell-layout/region-slot";

type NativeStackNavigationOptions = Exclude<
  NonNullable<ComponentProps<typeof Stack>["screenOptions"]>,
  (...args: never[]) => unknown
>;

interface ThemedStackBaseProps {
  backgroundColor: string;
  children?: ReactNode;
  screenOptions?: NativeStackNavigationOptions;
  // Screens whose content is another navigator. That navigator owns its own screens' appearance
  // boundary and leaf CenterSlot pin; wrapping it here would remount it or pin outside its inner
  // RNSScreen.
  nestedNavigatorScreens?: readonly string[];
  /** Screens with retained lifetime owners update appearance at their own leaves. */
  screenOwnedAppearance?: readonly string[];
}

interface ScreenContent {
  route: { name: string };
  children: ReactNode;
}

export function renderThemedStackScreenLayout({
  routeName,
  content,
  nestedNavigatorScreens,
  screenOwnedAppearance,
}: {
  routeName: string;
  content: ReactNode;
  nestedNavigatorScreens?: readonly string[];
  screenOwnedAppearance?: readonly string[];
}): ReactElement {
  if (nestedNavigatorScreens?.includes(routeName) && isValidElement(content)) {
    return content;
  }
  const body =
    screenOwnedAppearance?.includes(routeName) && isValidElement(content) ? (
      content
    ) : (
      <AppearanceStyleBoundary>{content}</AppearanceStyleBoundary>
    );
  // Pin the settled native center-row width inside each leaf `<Screen>` because
  // `react-native-screens` sizes `<Screen>` from native `frameSize` rather than its parent View.
  return <CenterSlot>{body}</CenterSlot>;
}

function ThemedStackBase({
  backgroundColor,
  children,
  screenOptions,
  nestedNavigatorScreens,
  screenOwnedAppearance,
}: ThemedStackBaseProps) {
  const themedScreenOptions = useMemo<NativeStackNavigationOptions>(
    () => ({
      ...screenOptions,
      contentStyle: [{ backgroundColor }, screenOptions?.contentStyle],
    }),
    [backgroundColor, screenOptions],
  );
  // Appearance changes remount each screen's content below the native stack, so the navigator
  // and its screen containers keep their identity. See docs/unistyles.md.
  const screenLayout = useCallback(
    ({ route, children: content }: ScreenContent): ReactElement =>
      renderThemedStackScreenLayout({
        routeName: route.name,
        content,
        nestedNavigatorScreens,
        screenOwnedAppearance,
      }),
    [nestedNavigatorScreens, screenOwnedAppearance],
  );

  return (
    <Stack screenOptions={themedScreenOptions} screenLayout={screenLayout}>
      {children}
    </Stack>
  );
}

export const ThemedStack = withUnistyles(ThemedStackBase, (theme) => ({
  backgroundColor: theme.colors.surface0,
}));
