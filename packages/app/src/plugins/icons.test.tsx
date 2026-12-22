// @vitest-environment jsdom
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginIconProps } from "@getpaseo/plugin";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import Bot from "lucide-react-native/icons/bot";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import Svg, { SvgXml } from "react-native-svg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replaceProviderSnapshotIcons } from "@/data/provider-icons";
import { runPluginClientBundle, type PluginClientRuntime } from "./evaluate";
import {
  Icon,
  parsePluginIcon,
  parseSerializablePluginIcon,
  pluginIconComponent,
  PluginIconView,
  ProviderIcon,
} from "./icons";
import { PluginInstallationProvider } from "./installation-provider";
import type { InstalledPlugin } from "./types";

const SVG = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M4 4h16v16H4z" /></svg>';
const SVG_ICON = { svg: SVG };

const GLYPHS = new Set<unknown>([Bot, Svg, SvgXml]);

afterEach(() => {
  cleanup();
  replaceProviderSnapshotIcons("host-a", []);
  replaceProviderSnapshotIcons("host-b", []);
});

function makePlugin(serverId: string): InstalledPlugin {
  return {
    id: "icons-test",
    serverId,
    clientBundle: "",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "icons-test",
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    queryClient: new QueryClient(),
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: [],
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

/** Expands function components down to what reaches the screen: a Lucide glyph, SvgXml, or DOM. */
function draw(node: ReactNode): ReactElement | null {
  if (!isValidElement(node)) return null;
  const { type } = node;
  if (typeof type !== "function" || GLYPHS.has(type)) return node;
  return draw((type as (props: unknown) => ReactNode)(node.props));
}

/** What the test stub drew for a Lucide icon: its name, size and color. */
function drawnLucideIcon(container: HTMLElement) {
  const drawn = container.querySelector("[data-icon]");
  return (
    drawn && {
      icon: drawn.getAttribute("data-icon"),
      size: drawn.getAttribute("size"),
      color: drawn.getAttribute("color"),
    }
  );
}

function BadgeIcon({ size, color }: PluginIconProps) {
  return <span data-size={size} data-color={color} />;
}

describe("PluginIconView", () => {
  it("draws a Lucide name as that Lucide icon once the catalog has loaded", async () => {
    const { container } = render(<PluginIconView icon="Settings" size={18} color="#123456" />);
    expect(container.querySelector("[data-icon]")).toBeNull();
    await waitFor(() => expect(container.querySelector("[data-icon]")).not.toBeNull());
    expect(drawnLucideIcon(container)).toEqual({ icon: "Settings", size: "18", color: "#123456" });
  });

  it("draws inline SVG sized to the surface, with color reaching currentColor", () => {
    expect(draw(<PluginIconView icon={SVG_ICON} size={18} color="#123456" />)).toMatchObject({
      type: SvgXml,
      props: { xml: SVG, width: 18, height: 18, color: "#123456" },
    });
  });

  it("draws a component with the surface's size and color", () => {
    expect(draw(<PluginIconView icon={BadgeIcon} size={18} color="#123456" />)).toMatchObject({
      type: "span",
      props: { "data-size": 18, "data-color": "#123456" },
    });
  });
});

describe("parsePluginIcon", () => {
  it("normalizes each icon form and warns while keeping unknown Lucide icon names", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(parsePluginIcon("Workspace panel files", " Settings ")).toBe("Settings");
      expect(parsePluginIcon("Workspace panel files", { svg: `\n${SVG}\n` })).toEqual({
        svg: SVG,
      });
      expect(parsePluginIcon("Workspace panel files", BadgeIcon)).toBe(BadgeIcon);
      expect(parsePluginIcon("Workspace panel files", "NotALucideIcon")).toBe("NotALucideIcon");
      expect(parseSerializablePluginIcon("Attachment source issues", "NotALucideIcon")).toBe(
        "NotALucideIcon",
      );
      expect(warn).toHaveBeenCalledTimes(2);
      expect(
        draw(createElement(pluginIconComponent("NotALucideIcon"), { size: 16, color: "#000000" })),
      ).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["", "Workspace panel files has no icon"],
    [
      { svg: "<svg><script>run()</script></svg>" },
      "Workspace panel files has an invalid icon: script elements are not allowed",
    ],
    [{ svg: "hello" }, "Workspace panel files has an invalid icon: not an SVG document"],
    [
      { path: "icon.svg" },
      "Workspace panel files has an invalid icon: expected a Lucide icon name, { svg }, or a component",
    ],
  ])("rejects %j", (icon, message) => {
    expect(() => parsePluginIcon("Workspace panel files", icon as never)).toThrow(message);
  });

  it("refuses a component where the icon is stored as data", () => {
    expect(() =>
      parseSerializablePluginIcon("Attachment source issues", BadgeIcon as never),
    ).toThrow(
      "Attachment source issues has an invalid icon: expected a Lucide icon name or { svg }",
    );
  });
});

describe("Icon", () => {
  it("renders a host Lucide icon by name with the requested presentation", async () => {
    const { container } = render(<Icon name="Settings" size={18} color="#123456" />);
    await waitFor(() =>
      expect(drawnLucideIcon(container)).toEqual({
        icon: "Settings",
        size: "18",
        color: "#123456",
      }),
    );
  });

  it("renders a plugin's own SVG through the icon prop", () => {
    expect(draw(Icon({ icon: { svg: SVG }, size: 18, color: "#123456" }))).toMatchObject({
      type: SvgXml,
      props: { xml: SVG, width: 18, color: "#123456" },
    });
  });

  it("renders nothing for an unusable icon", () => {
    expect(Icon({ name: "NotALucideIcon" })).toBeNull();
    expect(Icon({ name: "Icon" })).toBeNull();
    expect(Icon({ name: "createLucideIcon" })).toBeNull();
    expect(Icon({ icon: { svg: '<svg onload="run()"></svg>' } })).toBeNull();
  });
});

describe("ProviderIcon", () => {
  function hostWrapper(serverId: string) {
    const plugin = makePlugin(serverId);
    return function Wrapper({ children }: { children: ReactNode }) {
      return <PluginInstallationProvider plugin={plugin}>{children}</PluginInstallationProvider>;
    };
  }

  it("renders built-in, catalog, host-scoped daemon plugin SVGs, reactive updates, and fallback icons", () => {
    const evaluated = runPluginClientBundle(
      { serverId: "host-a", pluginId: "icons-test" },
      `(function(require) {
        const { ProviderIcon } = require("@getpaseo/plugin/client/ui");
        return {
          default: function(plugin) {
            plugin.addSurface("main", function() { return null; });
            plugin.__ProviderIcon = ProviderIcon;
            return function() {};
          },
        };
      })`,
      {} as PluginClientRuntime,
    );
    expect(evaluated.surfaces.map((s) => s.id)).toEqual(["main"]);

    const hostASvg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
    const hostBSvg = '<svg viewBox="0 0 24 24"><path d="M12 2L2 22h20z" /></svg>';
    replaceProviderSnapshotIcons("host-a", [{ provider: "direct-example", iconSvg: hostASvg }]);
    replaceProviderSnapshotIcons("host-b", [{ provider: "direct-example", iconSvg: hostBSvg }]);

    const wrapper = hostWrapper("host-a");

    // Built-in provider resolves without hostId
    const builtin = renderHook(
      () => ProviderIcon({ provider: "codex", size: 18, color: "#123456" }),
      { wrapper },
    );
    expect(draw(builtin.result.current)).toMatchObject({
      type: Svg,
      props: { width: 18, height: 18, fill: "#123456" },
    });

    // Catalog provider resolves with defaults
    const catalog = renderHook(() => ProviderIcon({ provider: "devin" }), { wrapper });
    expect(draw(catalog.result.current)).toMatchObject({
      type: SvgXml,
      props: { width: 24, height: 24, color: "currentColor" },
    });

    // Daemon-registered plugin provider defaults to enclosing installation host and reacts to updates
    const implicitHost = renderHook(
      () => ProviderIcon({ provider: "direct-example", size: 20, color: "#abcdef" }),
      { wrapper },
    );
    expect(draw(implicitHost.result.current)).toMatchObject({
      type: SvgXml,
      props: { xml: hostASvg, width: 20, height: 20, color: "#abcdef" },
    });

    const updatedSvg = '<svg viewBox="0 0 24 24"><path d="M1 1h22v22H1z" /></svg>';
    act(() => {
      replaceProviderSnapshotIcons("host-a", [{ provider: "direct-example", iconSvg: updatedSvg }]);
    });
    expect(draw(implicitHost.result.current)).toMatchObject({
      type: SvgXml,
      props: { xml: updatedSvg, width: 20, height: 20, color: "#abcdef" },
    });

    // Explicit hostId targets the named host without leaking across hosts
    const explicitHost = renderHook(
      () =>
        ProviderIcon({ provider: "direct-example", hostId: "host-b", size: 16, color: "#654321" }),
      { wrapper },
    );
    expect(draw(explicitHost.result.current)).toMatchObject({
      type: SvgXml,
      props: { xml: hostBSvg, width: 16, height: 16, color: "#654321" },
    });

    // Unknown provider falls back to Bot
    const fallback = renderHook(
      () =>
        ProviderIcon({
          provider: "unknown-provider",
          hostId: "host-a",
          size: 18,
          color: "#111111",
        }),
      { wrapper },
    );
    expect(draw(fallback.result.current)).toMatchObject({
      type: Bot,
      props: { size: 18, color: "#111111" },
    });
  });
});
