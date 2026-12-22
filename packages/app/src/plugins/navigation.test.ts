import type {
  PluginAgentPanelProps,
  PluginFilePanelProps,
  PluginOpenScreenInput,
  PluginScreenProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltinFilePanelProps } from "@/file-panels/panels";
import { usePanelStore } from "@/stores/panel-store";
import { createPluginNavigation, openPluginScreen } from "./navigation";
import { buildPluginSettingsRoute } from "./settings/routes";
import type { InstalledPlugin } from "./types";

const initialPanelState = usePanelStore.getState();

afterEach(() => {
  usePanelStore.setState(initialPanelState, true);
});

function createTestPlugin(screenIds: readonly string[]): InstalledPlugin {
  return {
    id: "review",
    serverId: "host-a",
    clientBundle: "",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: screenIds.map((id) => ({ id, title: id, Component: () => null })),
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    assistantSelectionActions: [],
    attachmentSources: [],
    themes: [],
    chatFooterItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}

describe("openPluginScreen", () => {
  it("validates screen input, runs beforeNavigate, remembers the host, and pushes the route", () => {
    const plugin = createTestPlugin(["main", "details"]);
    const events: string[] = [];

    openPluginScreen({
      plugin,
      screen: { screenId: "details", params: { itemId: "42", tab: "diff" } },
      beforeNavigate: () => events.push("beforeNavigate"),
      rememberHost: (contributionId, serverId) =>
        events.push(`remember:${contributionId}:${serverId}`),
      navigate: (route) => events.push(`navigate:${route}`),
    });

    expect(events).toEqual([
      "beforeNavigate",
      "remember:review/screens:host-a",
      "navigate:/h/host-a/plugin/review/surface/details?param.itemId=42&param.tab=diff",
    ]);
  });

  it("opens screens without params", () => {
    const plugin = createTestPlugin(["main"]);
    const routes: string[] = [];

    openPluginScreen({
      plugin,
      screen: { screenId: "main" },
      rememberHost: () => undefined,
      navigate: (route) => routes.push(route),
    });

    expect(routes).toEqual(["/h/host-a/plugin/review/surface/main"]);
  });

  it("rejects unknown screens and invalid inputs before navigating or remembering host", () => {
    const plugin = createTestPlugin(["main"]);
    const sideEffects: string[] = [];
    const call = (screen: unknown) =>
      openPluginScreen({
        plugin,
        screen: screen as PluginOpenScreenInput,
        beforeNavigate: () => sideEffects.push("beforeNavigate"),
        rememberHost: () => sideEffects.push("rememberHost"),
        navigate: () => sideEffects.push("navigate"),
      });

    expect(() => call({ screenId: "missing" })).toThrow("Plugin screen is unavailable: missing");
    expect(() => call({ screenId: "main", params: { count: 1 } })).toThrow(
      "Plugin screen param count must be a string",
    );
    expect(() => call("main")).toThrow("openScreen takes { screenId, params? }");
    expect(sideEffects).toEqual([]);
  });

  it("dismisses an open mobile sidebar drawer when opening a plugin screen", () => {
    const plugin = createTestPlugin(["main"]);
    usePanelStore.getState().showMobileAgentList();
    const routes: string[] = [];

    openPluginScreen({
      plugin,
      screen: { screenId: "main" },
      rememberHost: () => undefined,
      navigate: (route) => routes.push(route),
    });

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(routes).toEqual(["/h/host-a/plugin/review/surface/main"]);
  });

  it("keeps the mobile sidebar drawer open when screen input validation fails", () => {
    const plugin = createTestPlugin(["main"]);
    usePanelStore.getState().showMobileAgentList();

    expect(() =>
      openPluginScreen({
        plugin,
        screen: { screenId: "missing" },
        rememberHost: () => undefined,
        navigate: () => undefined,
      }),
    ).toThrow("Plugin screen is unavailable: missing");

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
  });
});

describe("createPluginNavigation", () => {
  it("dismisses an open mobile sidebar drawer on openSurface and openSettings", () => {
    const routes: unknown[] = [];
    const navigation = createPluginNavigation(
      { serverId: "host-a", workspaceId: null },
      {
        navigate: (route) => routes.push(route),
        rememberHost: () => undefined,
      },
    );

    usePanelStore.getState().showMobileAgentList();
    navigation.openSurface("review", "details", { tab: "diff" });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");

    usePanelStore.getState().showMobileAgentList();
    navigation.openSettings("review", "general");
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");

    expect(routes).toEqual([
      "/h/host-a/plugin/review/surface/details?param.tab=diff",
      buildPluginSettingsRoute("host-a", "review", "general"),
    ]);
  });
});

// Compile-time checks: all plugin panel/screen props include openScreen, while built-in file panels omit it.
type _WorkspaceHasOpenScreen = PluginWorkspacePanelProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _AgentHasOpenScreen = PluginAgentPanelProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _FileHasOpenScreen = PluginFilePanelProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _ScreenHasOpenScreen = PluginScreenProps["openScreen"] extends (
  input: PluginOpenScreenInput,
) => void
  ? true
  : never;
type _BuiltinOmitsOpenScreen = "openScreen" extends keyof BuiltinFilePanelProps ? never : true;
const _typeChecks: [
  _WorkspaceHasOpenScreen,
  _AgentHasOpenScreen,
  _FileHasOpenScreen,
  _ScreenHasOpenScreen,
  _BuiltinOmitsOpenScreen,
] = [true, true, true, true, true];
void _typeChecks;
