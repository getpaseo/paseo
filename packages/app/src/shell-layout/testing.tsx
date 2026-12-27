import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { View, type ViewStyle } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { LeftSidebar } from "@/components/left-sidebar";
import { SidebarModelProvider } from "@/components/sidebar/workspaces";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { DragProvider } from "@/dnd";
import { AddHostProvider } from "@/hosts/add-host";
import { i18n } from "@/i18n/i18next";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { TestNavigationRouter } from "@/navigation/route-location/testing";
import { WindowChromeProvider } from "@/utils/desktop-window";
import { ShellLayoutProvider, useShellLayout } from "./provider";
import { RegionSlot } from "./region-slot";
import type { ShellIntent, ShellStructuralLayout } from "./types";
import { ZERO_SAFE_AREA_INSETS } from "./viewport-model";
import { ViewportProvider } from "./viewport-provider";

const SHELL_FILL_STYLE = { flex: 1 } as const;
const SHELL_ROW_STYLE = { flex: 1, flexDirection: "row" } as const;

export function ShellBaseProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreActionsProvider>
          <ToastProvider>
            <PortalProvider>
              <DragProvider>{children}</DragProvider>
            </PortalProvider>
          </ToastProvider>
        </CoreActionsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

function LeadingShellInner({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <AddHostProvider>
      <SidebarCalloutProvider>
        <ShellBaseProviders queryClient={queryClient}>
          <ViewportProvider>
            <WindowChromeProvider>{children}</WindowChromeProvider>
          </ViewportProvider>
        </ShellBaseProviders>
      </SidebarCalloutProvider>
    </AddHostProvider>
  );
}

export function LeadingShellProviders({
  queryClient,
  style = SHELL_FILL_STYLE,
  safeArea = ZERO_SAFE_AREA_INSETS,
  children,
}: {
  queryClient: QueryClient;
  style?: ViewStyle;
  safeArea?: EdgeInsets;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={style}>
      <SafeAreaInsetsContext.Provider value={safeArea}>
        <LeadingShellInner queryClient={queryClient}>{children}</LeadingShellInner>
      </SafeAreaInsetsContext.Provider>
    </GestureHandlerRootView>
  );
}

function LeadingShellRegion({
  rowStyle,
  renderSiblings,
}: {
  rowStyle: ViewStyle;
  renderSiblings?: (layout: ShellStructuralLayout) => { before?: ReactNode; after?: ReactNode };
}) {
  const layout = useShellLayout();
  const siblings = renderSiblings?.(layout);
  return (
    <View style={rowStyle}>
      {siblings?.before}
      <RegionSlot geometry={layout.leading} testID="leading-region-slot">
        <SidebarModelProvider active keyboardNavigationActive={false}>
          <LeftSidebar active />
        </SidebarModelProvider>
      </RegionSlot>
      {siblings?.after}
    </View>
  );
}

export function LeadingShellFixture({
  queryClient,
  intent,
  initialPathname,
  rootStyle,
  rowStyle = SHELL_ROW_STYLE,
  safeArea,
  renderSiblings,
}: {
  queryClient: QueryClient;
  intent: ShellIntent;
  initialPathname?: string;
  rootStyle?: ViewStyle;
  rowStyle?: ViewStyle;
  safeArea?: EdgeInsets;
  renderSiblings?: (layout: ShellStructuralLayout) => { before?: ReactNode; after?: ReactNode };
}) {
  const region = <LeadingShellRegion rowStyle={rowStyle} renderSiblings={renderSiblings} />;
  return (
    <LeadingShellProviders queryClient={queryClient} style={rootStyle} safeArea={safeArea}>
      <ShellLayoutProvider intent={intent}>
        <MobilePanelsProvider>
          {initialPathname ? (
            <TestNavigationRouter initialPathname={initialPathname}>{region}</TestNavigationRouter>
          ) : (
            region
          )}
        </MobilePanelsProvider>
      </ShellLayoutProvider>
    </LeadingShellProviders>
  );
}
