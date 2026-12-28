import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createInstalledPlugin, disposeInstalledPlugin } from "@/test/installed-plugin";
import { usePaseo, useComposers, type PluginComposerSectionProps } from "@getpaseo/plugin/client";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import type { InstalledPlugin } from "./types";
import { PluginComposerSections } from "./composer-sections";

const catalog = vi.hoisted<{ plugins: InstalledPlugin[] }>(() => ({ plugins: [] }));
vi.mock("./registry", () => ({ useInstalledPlugins: () => catalog.plugins }));

function Section({ agentId, workspaceId, host }: PluginComposerSectionProps) {
  const api = usePaseo();
  const composers = useComposers({ agentId });
  expect(typeof api.agents.ref).toBe("function");
  expect(composers).toEqual([]);
  return (
    <span>
      {host.id}/{workspaceId}/{agentId}
    </span>
  );
}

function installation(serverId: string): InstalledPlugin {
  return {
    ...createInstalledPlugin(serverId),
    id: "replies",
    composerSections: [{ id: "suggestions", Component: Section }],
  };
}

const toast = { show: () => () => {}, copied() {}, error() {} };

function render(agentId: string, enabled = true) {
  return renderToStaticMarkup(
    <ToastApiProvider api={toast}>
      <PluginComposerSections
        serverId="host-a"
        workspaceId="workspace"
        agentId={agentId}
        enabled={enabled}
      />
    </ToastApiProvider>,
  );
}

describe("composer sections", () => {
  it("does not mount section content when its host has no visible composer", async () => {
    const plugin = installation("host-a");
    catalog.plugins = [plugin];
    expect(render("first", false)).toBe("");
    expect(render("first", true)).toBe("<span>host-a/workspace/first</span>");
    await disposeInstalledPlugin(plugin);
  });

  it("scopes sections to the composer host and supplies the current agent with installation hooks", async () => {
    const first = installation("host-a");
    const other = installation("host-b");
    catalog.plugins = [first, other];
    expect(render("first")).toBe("<span>host-a/workspace/first</span>");
    expect(render("second")).toBe("<span>host-a/workspace/second</span>");
    catalog.plugins = [other];
    expect(render("second")).toBe("");
    await disposeInstalledPlugin(first);
    await disposeInstalledPlugin(other);
  });
  it("adds no title, button, or spacer when a section returns null", async () => {
    const plugin = installation("host-a");
    plugin.composerSections[0].Component = () => null;
    catalog.plugins = [plugin];
    expect(render("agent")).toBe("");
    await disposeInstalledPlugin(plugin);
  });
});
