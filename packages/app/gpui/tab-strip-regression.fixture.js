/* oxlint-disable react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal native regression scene. */
/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { I18nextProvider } from "react-i18next";
import { AppRegistry, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { UnistylesProvider } from "./adapters/unistyles";
import { CoreActionsProvider } from "../src/core-actions";
import { i18n } from "../src/i18n/i18next";
import { TabStrip } from "../src/screens/workspace/tabs/tab-strip";
import {
  createTestTabPresentationResolver,
  createTestTabStripItem,
  DEFAULT_TEST_TAB_STRIP_PROPS,
} from "../src/screens/workspace/tabs/tab-strip-test-fixture";

const LONG_TITLE = "Performance Lead workspace switching blank frame investigation";

// A split pane with its own actions beside the rail. These label mixes made Yoga under-shrink the
// row, which pushed the add button under those actions.
const SPLIT_STRIP = { width: 400, split: true };

// Every chip is sized by Yoga from its own label, so each strip names its tabs after the label.
const STRIPS = [
  // Room for every tab: the row hugs its chips and keeps the add button inline.
  { name: "fit", width: 900, tabs: ["hi", "files", "changes", "long", "loading"] },
  // Too narrow for the minimum widths: the chips move into the horizontal scroll view.
  { name: "scroll", width: 360, tabs: ["hi", "files", "changes", "long", "more", "other"] },
  // Fits only if the long chips shrink.
  { name: "tight", width: 320, tabs: ["hi", "long", "longer"] },
  { name: "split", ...SPLIT_STRIP, tabs: ["lead", "diff", "agent", "path"] },
  // The same mix with a title far wider than the maximum tab.
  { name: "splitwide", ...SPLIT_STRIP, tabs: ["lead", "diff", "agent", "wide"] },
  // Short chips at or near the minimum beside a long one.
  { name: "splitshort", ...SPLIT_STRIP, width: 380, tabs: ["hi", "files", "agent", "long"] },
];

const LABELS = {
  hi: "Hi",
  files: "Files",
  changes: "Changes",
  long: LONG_TITLE,
  longer: `${LONG_TITLE} and verification notes`,
  more: "More",
  other: "Other",
  lead: "Performance Lead",
  diff: "Diff",
  agent: "New Agent",
  path: "/home/moboudra/dev/leads/performance",
  wide: `${LONG_TITLE}, then the notes, the traces and the follow-up plan`,
};

const resolveReady = createTestTabPresentationResolver(
  Object.fromEntries(
    STRIPS.flatMap((strip) => strip.tabs.map((tab) => [`${strip.name}-${tab}`, LABELS[tab]])),
  ),
);

// One chip carries the modified dot and one is still loading its title.
function resolvePresentation(tab, render) {
  return resolveReady(tab, (presentation, name) =>
    render(
      {
        ...presentation,
        modified: tab.tabId === "fit-changes",
        titleState: tab.tabId === "fit-loading" ? "loading" : "ready",
      },
      name,
    ),
  );
}

const queryClient = new QueryClient();
const NOOP = () => {};
// Passing these is what draws the pane actions beside the rail.
const SPLIT_PANE_ACTIONS = {
  showPaneSplitActions: true,
  showPaneMaximizeAction: true,
  onSplitRight: NOOP,
  onSplitDown: NOOP,
  onTogglePaneMaximized: NOOP,
};

function TabStripRegression() {
  const [selected, setSelected] = React.useState("none");
  return (
    <GestureHandlerRootView testID="scene" style={styles.root}>
      <Text testID="selected-tab">{selected}</Text>
      {STRIPS.map((strip) => (
        <View key={strip.name} testID={`strip-${strip.name}`} style={{ width: strip.width }}>
          <TabStrip
            {...DEFAULT_TEST_TAB_STRIP_PROPS}
            {...(strip.split ? SPLIT_PANE_ACTIONS : null)}
            onSelect={setSelected}
            tabs={strip.tabs.map((tab) =>
              createTestTabStripItem(`${strip.name}-${tab}`, tab === "hi"),
            )}
            resolvePresentation={resolvePresentation}
            availableWidth={strip.width}
            isFocused
          />
        </View>
      ))}
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, gap: 16, padding: 16, backgroundColor: theme.colors.surface0 },
}));

function TabStripRegressionRoot() {
  return (
    <UnistylesProvider>
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <PortalProvider>
              <TabStripRegression />
            </PortalProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>
    </UnistylesProvider>
  );
}

AppRegistry.registerComponent("Paseo", () => TabStripRegressionRoot);
