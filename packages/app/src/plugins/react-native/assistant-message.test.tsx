/**
 * @vitest-environment jsdom
 */
import appPackage from "../../../package.json";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hostClient = vi.hoisted(() => ({ invokePluginRpc: async () => null }));
vi.mock("@/runtime/host-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime/host-runtime")>()),
  useHostRuntimeClient: () => hostClient as unknown as DaemonClient,
  useHosts: () => [{ serverId: "host-1", label: "Local" }],
}));
vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => false,
}));
vi.mock("../navigation", () => ({
  createPluginNavigation: () => ({}),
}));
vi.mock("../client-runtime", () => ({
  createPluginClientRuntime: () => ({
    paseo: {},
    dispose: () => {},
    rpc: async () => undefined,
    openSurface: () => undefined,
    openPanel: () => undefined,
    addComposerPill: () => ({ update() {}, remove() {} }),
    addHeaderButton: () => ({ update() {}, remove() {} }),
  }),
}));
vi.mock("../icons", () => ({
  Icon: () => null,
  PluginIconView: () => null,
  pluginIconComponent: () => () => null,
}));
// The Markdown parser needs WASM; the fallback only has to receive the text.
vi.mock("./markdown", () => ({
  Markdown: ({ children }: { children: string }) => <span data-markdown>{children}</span>,
}));

import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { AssistantMessage } from "./assistant-message";

const audio = { play: async () => 0 };

// Claims replies that hold a ```card fence: the fence becomes a card, the rest a text item.
const bundle = `(function(require) {
  const React = require("react");
  return { default: function(plugin) {
    plugin.addTimelineTransformer({
      id: "cards",
      query: { itemType: "assistant_message" },
      transform({ item }) {
        const match = /^([\\s\\S]*?)\\n?\`\`\`card\\n([\\s\\S]*?)\\n\`\`\`/.exec(item.text);
        if (!match) return undefined;
        if (item.text === "hidden") return { items: [] };
        return { items: [
          { type: "plugin", kind: "card-text", version: 1, data: { text: match[1] } },
          { type: "plugin", kind: "card", version: 1, data: { label: match[2] } },
        ] };
      },
    });
    const schema = { safeParse(value) { return { success: true, data: value }; } };
    plugin.addTimelineRenderer({
      kind: "card",
      version: 1,
      schema,
      Component: (props) => React.createElement("b", null, props.agentId + ":" + props.item.data.label),
    });
    plugin.addTimelineRenderer({
      kind: "card-text",
      version: 1,
      schema,
      Component: (props) => React.createElement("i", null, props.item.data.text),
    });
    return function() {};
  } };
})`;

const roots: Array<ReturnType<typeof createRoot>> = [];
const containers: HTMLElement[] = [];

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pluginExecutionApprovals.setDecision("host-1", "cards", "approved");
  pluginRegistry.installCatalog(
    "host-1",
    [{ id: "cards", requirements: { paseo: `>=${appPackage.version}` }, clientBundle: bundle }],
    { client: {} as DaemonClient, audio },
  );
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const container of containers.splice(0)) container.remove();
  pluginRegistry.removeHost("host-1");
  pluginExecutionApprovals.clearHost("host-1");
  vi.unstubAllGlobals();
});

async function render(text: string) {
  const container = document.createElement("div");
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(<AssistantMessage hostId="host-1" agentId="agent-1" text={text} />),
  );
  return container;
}

describe("AssistantMessage", () => {
  it("draws a reply through the installed transformers and renderers", async () => {
    const container = await render("Here it is:\n```card\nFour tests passed\n```");

    expect(container.querySelector("i")?.textContent).toBe("Here it is:");
    expect(container.querySelector("b")?.textContent).toBe("agent-1:Four tests passed");
    expect(container.querySelector("[data-markdown]")).toBeNull();
  });

  it("draws a reply a transformer empties as Markdown", async () => {
    const container = await render("hidden");

    expect(container.querySelector("[data-markdown]")?.textContent).toBe("hidden");
  });

  it("draws a reply no transformer claims as Markdown", async () => {
    const container = await render("Just **text**.");

    expect(container.querySelector("[data-markdown]")?.textContent).toBe("Just **text**.");
    expect(container.querySelector("b")).toBeNull();
  });
});
