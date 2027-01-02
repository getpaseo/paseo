import React, {
  act,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { PluginCleanup } from "@getpaseo/plugin";
import {
  usePaseo,
  type PluginClientContext,
  type PluginCodeBlockRendererContribution,
  type PluginCodeBlockRenderInput,
} from "@getpaseo/plugin/client";
import { AgentStreamView, type AgentStreamViewProps } from "@/agent-stream/view";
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
    const chart = {
      language: "chart",
      phase: "complete",
      closed: true,
      messagePhase: "complete",
    } as const;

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

  it("tries a component that threw again when its fence closes and when the message finishes", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Chart({ needs }: { needs: string }): ReactElement {
      if (needs) throw new Error(`waiting for ${needs}`);
      return <output data-renderer="chart" />;
    }
    install(
      plugin("alpha", [
        {
          id: "chart",
          languages: ["chart", "report"],
          render({ language, closed, messagePhase }) {
            if (language === "chart") return <Chart needs={closed ? "" : "the closing line"} />;
            return <Chart needs={messagePhase === "complete" ? "" : "the message"} />;
          },
        },
      ]),
    );

    renderOnHost("```chart\na");
    expect(drawnBy()).toEqual([]);
    renderOnHost("```chart\na\n```");
    expect(drawnBy()).toEqual(["chart"]);

    renderOnHost(fence("a", "report"), { streaming: true });
    expect(drawnBy()).toEqual([]);
    renderOnHost(fence("a", "report"));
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

/** What a renderer was last told about each fence, by its code. */
function progress(inputs: PluginCodeBlockRenderInput[]) {
  return Object.fromEntries(
    inputs.map(({ code, phase, closed, messagePhase }) => [code, { phase, closed, messagePhase }]),
  );
}

describe("a fence's progress and its message's", () => {
  let inputs: PluginCodeBlockRenderInput[];

  beforeEach(() => {
    inputs = [];
    install(plugin("alpha", [renderer("alpha", { inputs })]));
  });

  /** What the renderer is told in the frame that shows `text`. */
  function toldFor(text: string, options: { streaming?: boolean } = {}) {
    inputs.length = 0;
    renderOnHost(text, options);
    return progress(inputs);
  }

  const OPEN = "```chart\na";

  it("reports a fence that opens, closes, and is part of a finished reply", () => {
    const streaming = { streaming: true };
    expect(toldFor(OPEN, streaming)).toEqual({
      a: { phase: "streaming", closed: false, messagePhase: "streaming" },
    });
    expect(toldFor(`${OPEN}\n\`\`\``, streaming)).toEqual({
      a: { phase: "complete", closed: true, messagePhase: "streaming" },
    });
    renderOnHost(`${OPEN}\n\`\`\`\n\nBelow.`, streaming);
    expect(toldFor(`${OPEN}\n\`\`\`\n\nBelow.`)).toEqual({
      a: { phase: "complete", closed: true, messagePhase: "complete" },
    });
  });

  it.each([
    ["streamed", true],
    ["never streamed", false],
  ])("reports a missing closing line in a finished reply that %s", (_name, streamed) => {
    if (streamed) renderOnHost(OPEN, { streaming: true });

    expect(toldFor(OPEN)).toEqual({
      a: { phase: "complete", closed: false, messagePhase: "complete" },
    });
  });

  it("keeps every fence of a reply on the message's phase until the reply finishes", () => {
    const seen: PluginCodeBlockRenderInput[] = [];
    install(plugin("alpha", [renderer("alpha", { inputs: seen })]));
    const reply = [fence("a"), "Between.", fence("b"), LONG_PARAGRAPH, LONG_PARAGRAPH, "End."].join(
      "\n\n",
    );
    for (let end = 1; end <= reply.length; end += 5) {
      renderOnHost(reply.slice(0, end), { streaming: true });
    }
    const settled = { phase: "complete", closed: true, messagePhase: "streaming" };
    expect(progress(seen)).toEqual({ a: settled, b: settled });
    expect(new Set(seen.map((input) => input.messagePhase))).toEqual(new Set(["streaming"]));

    seen.length = 0;
    renderOnHost(reply);
    const finished = { phase: "complete", closed: true, messagePhase: "complete" };
    expect(progress(seen)).toEqual({ a: finished, b: finished });
  });

  it("tells fences apart around other code, HTML and lists", () => {
    const text = [
      "    ```chart\n    indented",
      fence("ts", "ts"),
      "<b>Note</b>",
      "- ```chart\n  cut\n- Next",
      "$$\nx\n$$",
      `> ${fence("quoted").replaceAll("\n", "\n> ")}`,
      "```math\ny\n```",
      "```chart\nlast",
    ].join("\n\n");

    const told = toldFor(text);

    expect(Object.entries(told).map(([code, { closed }]) => [code, closed])).toEqual([
      ["cut", false],
      ["quoted", true],
      ["last", false],
    ]);
  });

  it("reports the closing line of each block as the reader sees it drawn", () => {
    const text = [
      "- ```chart\n  closed at the margin\n```",
      "| a |\n| - |\n```ts",
      fence("below"),
    ].join("\n\n");

    const told = toldFor(text);

    expect(Object.entries(told).map(([code, { closed }]) => [code, closed])).toEqual([
      ["closed at the margin", true],
      ["below", true],
    ]);
  });
});

/** A card that holds what the reader types, labelled with the code and titled with its progress. */
function formRenderer(): PluginCodeBlockRendererContribution {
  function Form({ label, status }: { label: string; status: string }): ReactElement {
    const [value, setValue] = useState("");
    const change = useCallback(
      (event: ChangeEvent<HTMLInputElement>) => setValue(event.currentTarget.value),
      [],
    );
    return <input aria-label={label} title={status} value={value} onChange={change} />;
  }
  return {
    id: "form",
    languages: ["form"],
    render: ({ code, closed, messagePhase }) => (
      <Form label={code} status={`${closed ? "closed" : "open"}, ${messagePhase}`} />
    ),
  };
}

function field(label: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`No field labelled ${label}`);
  return input;
}

async function typeInto(input: HTMLInputElement, text: string): Promise<void> {
  await act(async () => {
    await userEvent.click(input);
    await userEvent.keyboard(text);
  });
  expect(input.value).toBe(text);
  expect(document.activeElement).toBe(input);
}

const IMAGE = "![Shot](https://example.com/shot.png)";
const LONG_PARAGRAPH = "word ".repeat(450).trim();

describe("interactive plugin code blocks", () => {
  beforeEach(() => install(plugin("alpha", [formRenderer()])));

  it.each([
    ["on its own", fence("name", "form")],
    ["in a list item", `- Item\n\n  ${fence("name", "form").replaceAll("\n", "\n  ")}`],
    ["after HTML", `<b>Note</b>\n\n${fence("name", "form")}`],
  ])("keeps a field %s mounted and focused until the reply finishes", async (_name, card) => {
    // The card can be drawn, and filled in, before its closing line arrives.
    let reply = `Fill this in.\n\n${card}`;
    renderOnHost(reply.slice(0, reply.lastIndexOf("\n")), { streaming: true });
    const input = field("name");
    expect(input.title).toBe("open, streaming");
    await typeInto(input, "Ada");
    renderOnHost(reply, { streaming: true });

    const arriving = [
      "\n\n",
      `${IMAGE} arrives beside the field`,
      ".\n\nA paragraph.\n",
      `\n${LONG_PARAGRAPH}\n`,
      `\n${LONG_PARAGRAPH}\n\nThe last`,
      " paragraph.",
    ];
    for (const text of arriving) {
      reply += text;
      renderOnHost(reply, { streaming: true });
      expect(field("name"), `after ${JSON.stringify(text.slice(0, 30))}`).toBe(input);
      expect(input.title).toBe("closed, streaming");
    }
    renderOnHost(reply);

    expect(field("name")).toBe(input);
    expect(input.title).toBe("closed, complete");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Ada");
  });

  it("keeps each field of a reply with several cards", async () => {
    const reply = [
      fence("first", "form"),
      fence("second", "form"),
      "Between.",
      fence("third", "form"),
    ]
      .join("\n\n")
      .concat("\n\nAfter.");
    const inputs: Record<string, HTMLInputElement> = {};
    for (let end = 1; end <= reply.length; end++) {
      renderOnHost(reply.slice(0, end), { streaming: true });
      for (const label of ["first", "second", "third"]) {
        const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
        if (input) inputs[label] ??= input;
      }
    }
    renderOnHost(reply);

    for (const label of ["first", "second", "third"]) expect(field(label)).toBe(inputs[label]);
  });

  it("lays out and copies a finished reply as if it had never streamed", () => {
    install(plugin("alpha", [formRenderer(), renderer("alpha")]));
    const reply = [
      "Before.",
      fence("one", "form"),
      "Between.",
      fence("decline:alpha"),
      LONG_PARAGRAPH,
      LONG_PARAGRAPH,
      `- Item\n\n  ${fence("two", "form").replaceAll("\n", "\n  ")}\n- Next`,
      "After.",
    ].join("\n\n");
    const measure = () => ({
      height: container.getBoundingClientRect().height,
      copied: createElementClipboardContent(container)?.plainText,
    });
    renderOnHost(reply);
    const expected = measure();
    act(() => root.unmount());
    root = createRoot(container);

    for (let end = 100; end < reply.length; end += 100) {
      renderOnHost(reply.slice(0, end), { streaming: true });
    }
    renderOnHost(reply);

    expect(measure()).toEqual(expected);
  });

  it.each([
    ["blocks", (label: string) => fence(label, "form"), "\n\n"],
    ["quoted", (label: string) => `> ${fence(label, "form").replaceAll("\n", "\n> ")}`, "\n>\n"],
  ])("leaves values in their own cards when a paragraph appears above %s", async (_, card, gap) => {
    const cards = [card("first"), card("second")].join(gap);
    renderOnHost(cards);
    await typeInto(field("first"), "Ada");
    await typeInto(field("second"), "Grace");

    renderOnHost(`A new paragraph.\n\n${cards}`);

    expect(field("first").value).toBe("Ada");
    expect(field("second").value).toBe("Grace");
  });

  it("leaves values in their own cards when a paragraph appears above a reply that streamed", async () => {
    const cards = `${fence("first", "form")}\n\n${fence("second", "form")}`;
    renderOnHost(cards, { streaming: true });
    renderOnHost(cards);
    await typeInto(field("first"), "Ada");
    await typeInto(field("second"), "Grace");

    // As long as the first card, so the second card's old place becomes the first card's.
    const paragraph = "x".repeat(fence("first", "form").length);
    renderOnHost(`${paragraph}\n\n${cards}`);

    expect(field("first").value).toBe("Ada");
    expect(field("second").value).toBe("Grace");
  });

  it("keeps the spaces that end an unfinished fence", () => {
    install(plugin("alpha", [renderer("alpha")]));
    const reply = "Intro.\n\n```chart\nvalue  ";
    renderOnHost(reply, { streaming: true });
    renderOnHost(reply);

    expect(container.querySelector("output")?.textContent).toBe("value  ");
  });

  it("leaves values in their own cards when a paragraph appears above them in a quote", async () => {
    const cards = ["first", "second"]
      .map((label) => `> ${fence(label, "form").replaceAll("\n", "\n> ")}`)
      .join("\n>\n");
    renderOnHost(cards);
    await typeInto(field("first"), "Ada");
    await typeInto(field("second"), "Grace");

    renderOnHost(`> A new paragraph.\n>\n${cards}`);

    expect(field("first").value).toBe("Ada");
    expect(field("second").value).toBe("Grace");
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

  function renderStream(
    options: Partial<
      Pick<
        AgentStreamViewProps,
        "readOnly" | "streamItems" | "streamHead" | "pendingPermissions" | "turnPresentation"
      >
    > = {},
  ): void {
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
                streamItems={STREAM_ITEMS}
                pendingPermissions={PLAN_PERMISSIONS}
                turnPresentation={IDLE_TURN}
                isAuthoritativeHistoryReady
                {...options}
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

  const pendingPermissions = new Map<string, PendingPermission>();

  function reply(text: string): StreamItem {
    const timestamp = new Date("2026-12-01T00:00:00.000Z");
    return { kind: "assistant_message", id: "message-1", text, timestamp };
  }

  /** The reply as the live row of a turn that is still running. */
  function live(text: string): void {
    renderStream({
      streamItems: [],
      streamHead: [reply(text)],
      turnPresentation: {
        isActive: true,
        isCancelling: false,
        startedAt: new Date("2026-12-01T00:00:00.000Z"),
        turnId: "turn-1",
      },
      pendingPermissions,
    });
  }

  it("calls the message complete only once all of its paced text is on screen", async () => {
    const seen: { messagePhase: string; shown: string }[] = [];
    function Probe({ messagePhase }: { messagePhase: string }): ReactElement {
      const ref = useRef<HTMLOutputElement>(null);
      useLayoutEffect(() => {
        const message = ref.current!.closest('[data-testid="assistant-message"]');
        seen.push({ messagePhase, shown: message!.textContent });
      });
      return <output ref={ref} />;
    }
    install(
      plugin("alpha", [
        {
          id: "probe",
          languages: ["chart"],
          render: ({ messagePhase }) => <Probe messagePhase={messagePhase} />,
        },
      ]),
    );
    const start = `${fence("a")}\n\nStart.`;
    const text = `${start}${" More words.".repeat(200)} The end.`;
    live(start);
    await expect.poll(() => container.querySelector("output")).not.toBeNull();

    // Arrives at once and is revealed over several frames. The turn ends before the last one.
    live(text);
    expect(container.textContent).not.toContain("The end.");
    expect(seen.map((frame) => frame.messagePhase)).not.toContain("complete");
    renderStream({ streamItems: [], streamHead: [reply(text)], pendingPermissions });
    await expect.poll(() => seen.at(-1)?.messagePhase).toBe("complete");

    for (const { messagePhase, shown } of seen)
      if (messagePhase === "complete") expect(shown).toContain("The end.");
  });

  it("keeps a field focused while its reply streams, finishes and joins the history", async () => {
    install(plugin("alpha", [formRenderer()]));
    const card = `Fill this in.\n\n${fence("name", "form")}\n`;
    live(card);
    await expect.poll(() => container.querySelector("input")).not.toBeNull();
    const input = field("name");
    await typeInto(input, "Ada");

    const paragraphs = "\nOne paragraph.\n\nAnother paragraph.\n\nThe last one.";
    live(card + paragraphs);
    await expect.poll(() => container.textContent).toContain("Another paragraph.");
    renderStream({ streamItems: [reply(card + paragraphs)], streamHead: [], pendingPermissions });

    expect(container.textContent).toContain("The last one.");
    expect(field("name")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Ada");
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
