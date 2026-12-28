import React, { act, useContext, useState, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginCleanup } from "@getpaseo/plugin";
import {
  usePaseo,
  type PluginClientContext,
  type PluginCodeBlockRendererContribution,
  type PluginCodeBlockRenderInput,
} from "@getpaseo/plugin/client";
import { AgentStreamView } from "@/agent-stream/view";
import { createElementClipboardContent } from "@/assistant-selection-copy/content.web";
import { CodeFenceRegistryContext, type CodeFenceRegistry } from "@/components/markdown/fence";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { createPaneFocusContextValue, PaneFocusProvider } from "@/panels/pane-context";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import { WorkspacePaneContent } from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useSessionStore } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { PluginHeaderButtons } from "../buttons/view";
import { pluginButtonStore } from "../buttons/store";
import { catalogFixture } from "../catalog-fixture";
import { pluginExecutionApprovals } from "../execution-approval";
import { Markdown } from "../react-native/markdown";
import { PluginInstallationProvider } from "../installation-provider";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";
import { PluginMarkdownSurface, usePluginMarkdownSurfaceBridge } from "../markdown-surface";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOSTS = ["host-a", "host-b"];
const NOOP_TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  fixtures = {};
  vi.stubGlobal("__codeBlockFixtures", fixtures);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  act(() => {
    for (const serverId of HOSTS) pluginRegistry.removeHost(serverId);
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface PluginSpec {
  id: string;
  serverId: string;
  renderers: PluginCodeBlockRendererContribution[];
}

function plugin(
  id: string,
  renderers: PluginCodeBlockRendererContribution[],
  serverId = "host-a",
): PluginSpec {
  return { id, serverId, renderers };
}

/** What a test hands its plugin's entry point, and what that entry point hands back. */
interface Fixture {
  renderers: PluginCodeBlockRendererContribution[];
  client?: PluginClientContext;
  removals?: PluginCleanup[];
}

let fixtures: Record<string, Fixture>;
let revision = 0;

/** A client bundle that registers its fixture's renderers. A new revision makes it a reload. */
function clientBundle(key: string): string {
  return `(function() {
  // revision ${++revision}
  return { default: function(client) {
    var fixture = globalThis.__codeBlockFixtures[${JSON.stringify(key)}];
    fixture.client = client;
    fixture.removals = fixture.renderers.map(function(entry) {
      return client.addCodeBlockRenderer(entry);
    });
    return function() {};
  } };
})`;
}

/** Publishes each named host's catalog through the app's registry, which evaluates the bundles. */
function install(...specs: PluginSpec[]): void {
  act(() => {
    for (const serverId of new Set(specs.map((spec) => spec.serverId))) {
      const ofHost = specs.filter((spec) => spec.serverId === serverId);
      for (const { id, renderers } of ofHost) {
        pluginExecutionApprovals.setDecision(serverId, id, "approved");
        fixtures[`${serverId}/${id}`] = { renderers };
      }
      pluginRegistry.installCatalog(
        serverId,
        ofHost.map(({ id }) =>
          catalogFixture({
            id,
            requirements: { paseo: ">=0.8.0" },
            clientBundle: clientBundle(`${serverId}/${id}`),
          }),
        ),
        { audio: { play: async () => 0 } },
      );
    }
  });
}

function installation(id: string, serverId = "host-a"): InstalledPlugin {
  const found = pluginRegistry
    .getSnapshot()
    .find((candidate) => candidate.serverId === serverId && candidate.id === id);
  if (!found) throw new Error(`${serverId}/${id} is not installed`);
  return found;
}

/** A renderer that draws `<output>` naming itself, unless the code tells it to decline or throw. */
function renderer(
  id: string,
  options: {
    languages?: string[];
    inputs?: PluginCodeBlockRenderInput[];
  } = {},
): PluginCodeBlockRendererContribution {
  return {
    id,
    languages: options.languages ?? ["chart"],
    render(input) {
      options.inputs?.push(input);
      if (input.code.includes(`decline:${id}`)) return null;
      if (input.code.includes(`throw:${id}`)) throw new Error(`${id} refused`);
      return <output data-renderer={id}>{input.code}</output>;
    },
  };
}

function fence(code: string, language = "chart"): string {
  return `\`\`\`${language}\n${code}\n\`\`\``;
}

function render(node: ReactNode): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={NOOP_TOAST}>{node}</ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
}

function contexts(inputs: PluginCodeBlockRenderInput[]) {
  return inputs.map((input) => ({
    context: input.context,
    workspaceId: "workspaceId" in input ? input.workspaceId : undefined,
    agentId: "agentId" in input ? input.agentId : undefined,
    host: input.host.id,
  }));
}

function renderOnHost(text: string, options: { streaming?: boolean } = {}): void {
  render(
    <PluginMarkdownSurface serverId="host-a">
      <MarkdownRenderer text={text} streaming={options.streaming} />
    </PluginMarkdownSurface>,
  );
}

function drawnBy(): (string | null)[] {
  return Array.from(container.querySelectorAll("output"), (node) =>
    node.getAttribute("data-renderer"),
  );
}

describe("plugin code block renderers", () => {
  it("asks plugins by plugin id and then registration order, ahead of built-in Mermaid", () => {
    install(
      plugin("zeta", [renderer("zeta-chart", { languages: ["chart", "mermaid"] })]),
      plugin("alpha", [renderer("alpha-first"), renderer("alpha-second")]),
      plugin("elsewhere", [renderer("elsewhere-chart")], "host-b"),
    );

    renderOnHost(`${fence("a,b")}\n\n${fence("graph TD", "mermaid")}`);

    expect(drawnBy()).toEqual(["alpha-first", "zeta-chart"]);
    expect(container.querySelector('[data-testid="mermaid-viewport"]')).toBeNull();
  });

  it("falls through a declining or throwing renderer and then to the normal code block", () => {
    install(
      plugin("alpha", [renderer("alpha", { languages: ["chart", "mermaid"] })]),
      plugin("beta", [renderer("beta")]),
    );

    renderOnHost(
      [
        fence("decline:alpha"),
        fence("throw:alpha"),
        fence("decline:alpha decline:beta"),
        fence("decline:alpha", "mermaid"),
      ].join("\n\n"),
    );

    expect(drawnBy()).toEqual(["beta", "beta"]);
    expect(container.textContent).toContain("decline:alpha decline:beta");
    expect(container.querySelector('[data-testid="mermaid-viewport"]')).not.toBeNull();
  });

  it("keeps the code block when render returns something other than an element", () => {
    install(
      plugin("alpha", [
        {
          id: "async",
          languages: ["chart"],
          render: (async () => null) as unknown as PluginCodeBlockRendererContribution["render"],
        },
      ]),
    );

    renderOnHost(fence("a,b"));

    expect(container.textContent).toContain("a,b");
  });

  it("gives a declined fence no element, which leaves it uncut in split Markdown", () => {
    install(plugin("alpha", [renderer("alpha")]));
    let registry: CodeFenceRegistry | undefined;
    function Probe() {
      registry = useContext(CodeFenceRegistryContext);
      return null;
    }
    render(
      <PluginMarkdownSurface serverId="host-a">
        <Probe />
      </PluginMarkdownSurface>,
    );
    const chart = { language: "chart", phase: "complete" } as const;

    expect(registry!.render({ ...chart, code: "decline:alpha" })).toBeNull();
    expect(registry!.render({ ...chart, code: "a,b" })).not.toBeNull();
  });

  it("shows the normal code block when the rendered component throws, until the code changes", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Chart({ code }: { code: string }): ReactElement {
      if (code.includes("broken")) throw new Error("chart exploded");
      return <output data-renderer="chart">{code}</output>;
    }
    install(
      plugin("alpha", [
        { id: "chart", languages: ["chart"], render: ({ code }) => <Chart code={code} /> },
      ]),
    );

    renderOnHost(fence("broken"));
    expect(drawnBy()).toEqual([]);
    expect(container.textContent).toContain("broken");

    renderOnHost(fence("fixed"));
    expect(drawnBy()).toEqual(["chart"]);
  });

  it("runs the rendered component under its plugin installation", () => {
    const seen: unknown[] = [];
    function Chart(): ReactElement {
      seen.push(usePaseo());
      return <output data-renderer="hooks">ok</output>;
    }
    install(plugin("alpha", [{ id: "chart", languages: ["chart"], render: () => <Chart /> }]));

    renderOnHost(fence("a,b"));

    expect(drawnBy()).toEqual(["hooks"]);
    expect(seen[0]).toBeDefined();
  });

  it("copies a custom rendered block as its fence", () => {
    install(plugin("alpha", [renderer("alpha")]));

    renderOnHost(`Before\n\n${fence("a,b")}\n\nAfter`);

    expect(createElementClipboardContent(container)?.plainText).toContain("```chart\na,b\n```");
  });

  it("draws the renderer of a plugin installed after the Markdown mounted", () => {
    install(plugin("alpha", []));
    renderOnHost(fence("a,b"));
    expect(drawnBy()).toEqual([]);

    install(plugin("alpha", []), plugin("beta", [renderer("late")]));

    expect(drawnBy()).toEqual(["late"]);
  });

  it("matches a renderer's languages without regard to case or surrounding spaces", () => {
    install(plugin("alpha", [renderer("alpha", { languages: [" CHART "] })]));

    renderOnHost(fence("a,b", "Chart"));

    expect(drawnBy()).toEqual(["alpha"]);
  });

  it("reads character references in a fence label", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    install(
      plugin("alpha", [renderer("alpha", { languages: ["chart", "c\\+"], inputs })]),
      plugin("beta", [renderer("beta", { languages: ["c++"] })]),
    );

    renderOnHost(fence("first", "ch&#97;rt"));
    expect(drawnBy()).toEqual(["alpha"]);
    expect(inputs.at(-1)).toMatchObject({ code: "first", language: "chart" });

    renderOnHost(`${fence("first", "ch&#97;rt")}\n\n${fence("second")}`);
    expect(drawnBy()).toEqual(["alpha", "alpha"]);

    // The parser removes escapes itself, so what is left of an escaped backslash is literal.
    renderOnHost(`${fence("a", "c\\+&#43;")}\n\n${fence("b", "c\\\\+")}`);
    expect(drawnBy()).toEqual(["beta", "alpha"]);
  });

  it("keeps the code block while its fence streams and draws it once the fence closes", () => {
    install(
      plugin("alpha", [
        {
          id: "chart",
          languages: ["chart"],
          render: ({ code, phase }) =>
            phase === "streaming" ? null : <output data-renderer="chart">{code}</output>,
        },
      ]),
    );

    renderOnHost("```chart\na,b", { streaming: true });
    expect(drawnBy()).toEqual([]);
    expect(container.textContent).toContain("a,b");

    // Closed, though the reply is still being written.
    renderOnHost(`${fence("a,b")}\n\nAnd`, { streaming: true });
    expect(drawnBy()).toEqual(["chart"]);
  });

  it("takes a removed renderer off the Markdown on screen and draws one added later", () => {
    install(plugin("alpha", [renderer("alpha")]));
    renderOnHost(fence("a,b"));
    const { client, removals } = fixtures["host-a/alpha"];

    act(() => void removals![0]());
    expect(drawnBy()).toEqual([]);
    expect(container.textContent).toContain("a,b");

    act(() => void client!.addCodeBlockRenderer(renderer("again")));
    expect(drawnBy()).toEqual(["again"]);
  });

  it("draws with the new code of a reloaded plugin", () => {
    install(plugin("alpha", [renderer("alpha")]));
    renderOnHost(fence("a,b"));

    install(
      plugin("alpha", [
        { id: "alpha", languages: ["chart"], render: () => <output data-renderer="reloaded" /> },
      ]),
    );

    expect(drawnBy()).toEqual(["reloaded"]);
  });

  it("keeps its registry while unrelated state changes", () => {
    install(plugin("alpha", [renderer("alpha")]));
    const registries = new Set<CodeFenceRegistry>();
    let rerender: () => void = () => undefined;
    function Probe() {
      registries.add(useContext(CodeFenceRegistryContext));
      return null;
    }
    const probe = <Probe />;
    function Surface() {
      const [, setTick] = useState(0);
      rerender = () => setTick((tick) => tick + 1);
      return <PluginMarkdownSurface serverId="host-a">{probe}</PluginMarkdownSurface>;
    }
    render(<Surface />);

    act(() => rerender());
    install(plugin("other", [renderer("other")], "host-b"));

    expect(registries.size).toBe(1);
  });
});

describe("plugin code block surface context", () => {
  it("tells a renderer whether it is in an agent, a workspace or only a host", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    install(plugin("alpha", [renderer("alpha", { inputs })]));

    render(
      <>
        <PluginMarkdownSurface serverId="host-a" workspaceId="workspace-1" agentId="agent-1">
          <MarkdownRenderer text={fence("agent")} />
        </PluginMarkdownSurface>
        <PluginMarkdownSurface serverId="host-a" workspaceId="workspace-1">
          <MarkdownRenderer text={fence("workspace")} />
        </PluginMarkdownSurface>
        <PluginMarkdownSurface serverId="host-a">
          <MarkdownRenderer text={fence("global")} />
        </PluginMarkdownSurface>
      </>,
    );

    expect(contexts(inputs)).toEqual([
      { context: "agent", workspaceId: "workspace-1", agentId: "agent-1", host: "host-a" },
      { context: "workspace", workspaceId: "workspace-1", agentId: undefined, host: "host-a" },
      { context: "global", workspaceId: undefined, agentId: undefined, host: "host-a" },
    ]);
  });

  it("gives plugin Markdown the surface around it, or the host when there is none", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    install(plugin("alpha", [renderer("alpha", { inputs })]));
    const alpha = installation("alpha");

    render(
      <>
        <PluginInstallationProvider plugin={alpha}>
          <Markdown>{fence("screen")}</Markdown>
        </PluginInstallationProvider>
        <PluginMarkdownSurface serverId="host-a" workspaceId="workspace-1">
          <PluginInstallationProvider plugin={alpha}>
            <Markdown>{fence("panel")}</Markdown>
          </PluginInstallationProvider>
        </PluginMarkdownSurface>
      </>,
    );

    expect(contexts(inputs).map((input) => input.context)).toEqual(["global", "workspace"]);
  });

  it("never asks a plugin about Markdown that no host surface surrounds", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    install(plugin("alpha", [renderer("alpha", { inputs, languages: ["chart", "mermaid"] })]));

    render(
      <>
        <MarkdownRenderer text={fence("a,b")} destinations="https" />
        <MarkdownRenderer text={fence("graph TD", "mermaid")} />
        <Markdown>{fence("outside")}</Markdown>
      </>,
    );

    expect(inputs).toEqual([]);
    expect(container.querySelector('[data-testid="mermaid-viewport"]')).not.toBeNull();
  });
});

function WorkspaceMarkdownPanel() {
  return <MarkdownRenderer text={fence("panel")} />;
}

// The workspace screen registers the real panels; this stands in for the one the pane test opens.
registerPanel(
  definePanel("draft", {
    component: WorkspaceMarkdownPanel,
    useDescriptor: () => {
      throw new Error("The test panel has no descriptor");
    },
  }),
);

const STREAM_FRAME_STYLE = { width: 600, height: 600 };
const DRAFT_TAB: WorkspaceTabDescriptor = {
  key: "tab-a",
  tabId: "tab-a",
  kind: "draft",
  target: { kind: "draft", draftId: "draft-a" },
};
const AGENT_CONTEXT = {
  serverId: "host-a",
  id: "agent-1",
  status: "idle" as const,
  cwd: "/repo",
  workspaceId: "workspace-1",
};
const STREAM_ITEMS: StreamItem[] = [
  {
    kind: "assistant_message",
    id: "message-1",
    text: fence("message"),
    timestamp: new Date("2026-12-01T00:00:00.000Z"),
  },
];
const PLAN_PERMISSIONS = new Map<string, PendingPermission>([
  [
    "plan-1",
    {
      key: "plan-1",
      agentId: "agent-1",
      request: {
        id: "plan-1",
        provider: "claude",
        name: "ExitPlanMode",
        kind: "plan",
        input: { plan: fence("plan") },
      },
    },
  ],
]);
const IDLE_TURN = { isActive: false, isCancelling: false, startedAt: null, turnId: null };

describe("plugin code block surfaces", () => {
  function installRecorder(inputs: PluginCodeBlockRenderInput[]) {
    install(plugin("alpha", [renderer("alpha", { inputs })]));
    return installation("alpha");
  }

  function distinctContexts(inputs: PluginCodeBlockRenderInput[]) {
    return Object.fromEntries(inputs.map((input, index) => [input.code, contexts(inputs)[index]]));
  }

  beforeEach(() => {
    useSessionStore.getState().initializeSession("host-a", null);
  });

  afterEach(() => {
    useSessionStore.setState({ sessions: {} });
  });

  it("puts a workspace pane's Markdown in that workspace", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    installRecorder(inputs);

    render(
      <WorkspaceScreenModelProvider
        model={createTestWorkspaceScreenModel(workspaceRef("host-a", "workspace-1"))}
      >
        <WorkspacePaneContent
          tab={DRAFT_TAB}
          panelRevision={0}
          paneId="pane-a"
          host="main"
          isPaneFocused
          isWorkspaceFocused
        />
      </WorkspaceScreenModelProvider>,
    );

    expect(distinctContexts(inputs)).toEqual({
      panel: {
        context: "workspace",
        workspaceId: "workspace-1",
        agentId: undefined,
        host: "host-a",
      },
    });
  });

  function renderStream(options: { readOnly?: boolean } = {}): void {
    render(
      <PortalProvider>
        <CoreRegistriesProvider>
          <PaneFocusProvider
            value={createPaneFocusContextValue({ isWorkspaceFocused: true, isPaneFocused: true })}
          >
            <View style={STREAM_FRAME_STYLE}>
              <AgentStreamView
                agentId="agent-1"
                serverId="host-a"
                context={AGENT_CONTEXT}
                readOnly={options.readOnly}
                streamItems={STREAM_ITEMS}
                pendingPermissions={PLAN_PERMISSIONS}
                turnPresentation={IDLE_TURN}
                isAuthoritativeHistoryReady
              />
            </View>
          </PaneFocusProvider>
          <FloatingPanelPortalHost />
        </CoreRegistriesProvider>
      </PortalProvider>,
    );
  }

  it("puts an agent's messages and plan in that agent", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    installRecorder(inputs);

    renderStream();

    const inAgent = {
      context: "agent",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      host: "host-a",
    };
    expect(distinctContexts(inputs)).toEqual({ message: inAgent, plan: inAgent });
  });

  it("puts a provider subagent's transcript in the workspace, as its ID names no agent", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    installRecorder(inputs);

    renderStream({ readOnly: true });

    expect(distinctContexts(inputs).message).toMatchObject({
      context: "workspace",
      workspaceId: "workspace-1",
    });
  });

  it("puts a header button's popover in the button's workspace", async () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    const button = pluginButtonStore.addHeaderButton(installRecorder(inputs), {
      id: "details",
      workspaceId: "workspace-1",
      button: {
        title: "Details",
        icon: "Inbox",
        behavior: { kind: "popover", Content: () => <Markdown>{fence("popover")}</Markdown> },
      },
    });
    render(
      <PortalProvider>
        <CoreRegistriesProvider>
          <PluginHeaderButtons serverId="host-a" workspaceId="workspace-1" />
          <FloatingPanelPortalHost />
        </CoreRegistriesProvider>
      </PortalProvider>,
    );

    act(() => container.querySelector<HTMLElement>('[role="button"]')!.click());

    await expect.poll(() => distinctContexts(inputs).popover?.context).toBe("workspace");
    act(() => button.remove());
  });

  it("carries its surface into a portal that drops React context", () => {
    const inputs: PluginCodeBlockRenderInput[] = [];
    installRecorder(inputs);
    let bridge: ((children: ReactNode) => ReactNode) | undefined;
    function Capture() {
      bridge = usePluginMarkdownSurfaceBridge();
      return null;
    }
    render(
      <PluginMarkdownSurface serverId="host-a" workspaceId="workspace-1" agentId="agent-1">
        <Capture />
      </PluginMarkdownSurface>,
    );

    // A native sheet mounts its content outside the tree that opened it.
    render(bridge!(<MarkdownRenderer text={fence("sheet")} />));

    expect(distinctContexts(inputs).sheet?.context).toBe("agent");
  });
});
