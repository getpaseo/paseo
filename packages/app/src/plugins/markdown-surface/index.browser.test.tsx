import React, { act, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginCodeBlockRenderInput } from "@getpaseo/plugin/client";
import { CodeFenceRegistryContext, type CodeFenceRegistry } from "@/components/markdown/fence";
import {
  HostMarkdownMatchersContext,
  type HostMarkdownMatcherSet,
} from "@/components/markdown/host-matchers";
import { catalogFixture } from "../catalog-fixture";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { PluginMarkdownSurface } from "./index";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOST_A = "surface-host-a";
const HOST_B = "surface-host-b";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function installCodeBlockPlugin(
  serverId: string,
  pluginId: string,
  onRender: (input: PluginCodeBlockRenderInput) => void,
) {
  const key = `${serverId}/${pluginId}`;
  vi.stubGlobal(`__surfaceHook_${key}`, onRender);
  act(() => {
    pluginExecutionApprovals.setDecision(serverId, pluginId, "approved");
    pluginRegistry.installCatalog(
      serverId,
      [
        catalogFixture({
          id: pluginId,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function() {
            return { default: function(client) {
              var hook = globalThis[${JSON.stringify(`__surfaceHook_${key}`)}];
              client.addCodeBlockRenderer({
                id: "chart",
                languages: ["chart"],
                render: function(input) {
                  hook(input);
                  return React.createElement("span", { "data-testid": "plugin-chart" }, input.context + ":" + (input.agentId || ""));
                }
              });
              return function() {};
            } };
          })`,
        }),
      ],
      { audio: { play: async () => 0 } },
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  act(() => {
    pluginRegistry.removeHost(HOST_A);
    pluginRegistry.removeHost(HOST_B);
    pluginExecutionApprovals.clearHost(HOST_A);
    pluginExecutionApprovals.clearHost(HOST_B);
  });
  vi.unstubAllGlobals();
});

describe("PluginMarkdownSurface", () => {
  it("fast-paths nested surfaces when no plugins register code blocks or matchers, while honoring dynamic agent-scoped extensions", () => {
    let defaultRegistry: CodeFenceRegistry | null = null;
    let outerRegistry: CodeFenceRegistry | null = null;
    let innerRegistry: CodeFenceRegistry | null = null;
    let innerMatchers: HostMarkdownMatcherSet | null = null;

    function ReadDefault() {
      defaultRegistry = useContext(CodeFenceRegistryContext);
      return null;
    }
    function ReadOuter() {
      outerRegistry = useContext(CodeFenceRegistryContext);
      return null;
    }
    function ReadInner() {
      innerRegistry = useContext(CodeFenceRegistryContext);
      innerMatchers = useContext(HostMarkdownMatchersContext);
      const rendered = innerRegistry.render({ code: "x", language: "chart", phase: "complete" });
      return rendered ?? <Text>fallback</Text>;
    }

    act(() => {
      root?.render(
        <>
          <ReadDefault />
          <PluginMarkdownSurface serverId={HOST_A} workspaceId="ws-1">
            <ReadOuter />
            <PluginMarkdownSurface serverId={HOST_A} workspaceId="ws-1" agentId="agent-1">
              <ReadInner />
            </PluginMarkdownSurface>
          </PluginMarkdownSurface>
        </>,
      );
    });

    // With 0 plugin extensions, neither outer nor inner allocates a fresh registry.
    expect(outerRegistry).toBe(defaultRegistry);
    expect(innerRegistry).toBe(defaultRegistry);
    expect(innerMatchers).toBeNull();

    // Installing a code-block plugin immediately activates agent-scoped rendering on the inner surface.
    const seen: PluginCodeBlockRenderInput[] = [];
    installCodeBlockPlugin(HOST_A, "chart-plugin", (input) => seen.push(input));
    expect(innerRegistry).not.toBe(defaultRegistry);
    expect(container?.querySelector('[data-testid="plugin-chart"]')?.textContent).toBe(
      "agent:agent-1",
    );
    expect(seen.at(-1)).toMatchObject({
      context: "agent",
      workspaceId: "ws-1",
      agentId: "agent-1",
    });
  });

  it("reuses the surrounding surface for identical place with plugins, and isolates a different host without plugins", () => {
    let outerRegistry: CodeFenceRegistry | null = null;
    let duplicateInnerRegistry: CodeFenceRegistry | null = null;
    let otherHostRegistry: CodeFenceRegistry | null = null;
    let defaultRegistry: CodeFenceRegistry | null = null;

    installCodeBlockPlugin(HOST_A, "chart-plugin", () => {});

    function Probe({ slot }: { slot: "default" | "outer" | "duplicate" | "other" }) {
      const registry = useContext(CodeFenceRegistryContext);
      if (slot === "default") defaultRegistry = registry;
      else if (slot === "outer") outerRegistry = registry;
      else if (slot === "duplicate") duplicateInnerRegistry = registry;
      else otherHostRegistry = registry;
      return null;
    }

    act(() => {
      root?.render(
        <>
          <Probe slot="default" />
          <PluginMarkdownSurface serverId={HOST_A} workspaceId="ws-1" agentId="agent-1">
            <Probe slot="outer" />
            <PluginMarkdownSurface serverId={HOST_A} workspaceId="ws-1" agentId="agent-1">
              <Probe slot="duplicate" />
            </PluginMarkdownSurface>
            <PluginMarkdownSurface serverId={HOST_B} workspaceId="ws-2">
              <Probe slot="other" />
            </PluginMarkdownSurface>
          </PluginMarkdownSurface>
        </>,
      );
    });

    expect(outerRegistry).not.toBe(defaultRegistry);
    // Identical place reuses the outer registry directly.
    expect(duplicateInnerRegistry).toBe(outerRegistry);
    // A nested surface for another host with 0 plugins does not inherit HOST_A's plugin renderers.
    expect(otherHostRegistry).not.toBe(outerRegistry);
    expect(otherHostRegistry).not.toBeNull();
    expect(
      (otherHostRegistry as CodeFenceRegistry | null)?.render({
        code: "x",
        language: "chart",
        phase: "complete",
      }),
    ).toBeNull();
  });

  it("preserves stateful child state when the first extension is installed and the last is removed", () => {
    let toggleExpanded: (() => void) | null = null;
    let mounts = 0;

    function StatefulPanel() {
      const [expanded, setExpanded] = React.useState(false);
      React.useEffect(() => {
        mounts += 1;
      }, []);
      toggleExpanded = () => setExpanded((current) => !current);
      const registry = useContext(CodeFenceRegistryContext);
      const rendered = registry.render({ code: "x", language: "chart", phase: "complete" });
      return (
        <div data-testid="stateful-panel" data-expanded={String(expanded)}>
          {rendered ?? <Text>fallback</Text>}
        </div>
      );
    }

    act(() => {
      root?.render(
        <PluginMarkdownSurface serverId={HOST_A} workspaceId="ws-1">
          <StatefulPanel />
        </PluginMarkdownSurface>,
      );
    });

    expect(mounts).toBe(1);
    act(() => toggleExpanded?.());
    expect(
      container?.querySelector('[data-testid="stateful-panel"]')?.getAttribute("data-expanded"),
    ).toBe("true");

    // Installing the first markdown extension must not remount the panel.
    installCodeBlockPlugin(HOST_A, "chart-plugin", () => {});
    expect(mounts).toBe(1);
    expect(
      container?.querySelector('[data-testid="stateful-panel"]')?.getAttribute("data-expanded"),
    ).toBe("true");
    expect(container?.querySelector('[data-testid="plugin-chart"]')?.textContent).toBe(
      "workspace:",
    );

    // Removing the last markdown extension must not remount the panel either.
    act(() => {
      pluginRegistry.removeHost(HOST_A);
    });
    expect(mounts).toBe(1);
    expect(
      container?.querySelector('[data-testid="stateful-panel"]')?.getAttribute("data-expanded"),
    ).toBe("true");
    expect(container?.querySelector('[data-testid="plugin-chart"]')).toBeNull();
  });

  it("propagates runtime theme changes to active plugin renderers", () => {
    const initialTheme = UnistylesRuntime.themeName;
    const initialAdaptive = UnistylesRuntime.hasAdaptiveThemes;
    const targetTheme = initialTheme === "light" ? "dark" : "light";
    const seenThemes: (string | undefined)[] = [];

    installCodeBlockPlugin(HOST_A, "chart-plugin", (input) => {
      seenThemes.push(input.theme.appearance);
    });

    function Probe() {
      const registry = useContext(CodeFenceRegistryContext);
      return registry.render({ code: "x", language: "chart", phase: "complete" });
    }

    try {
      act(() => {
        root?.render(
          <PluginMarkdownSurface serverId={HOST_A} workspaceId="ws-1">
            <Probe />
          </PluginMarkdownSurface>,
        );
      });
      const initialAppearance = seenThemes.at(-1);

      act(() => {
        UnistylesRuntime.setAdaptiveThemes(false);
        UnistylesRuntime.setTheme(targetTheme);
      });

      expect(seenThemes.at(-1)).toBe(targetTheme);
      expect(seenThemes.at(-1)).not.toBe(initialAppearance);
    } finally {
      act(() => {
        if (initialTheme) {
          UnistylesRuntime.setTheme(initialTheme);
        }
        UnistylesRuntime.setAdaptiveThemes(initialAdaptive);
      });
    }
  });
});
