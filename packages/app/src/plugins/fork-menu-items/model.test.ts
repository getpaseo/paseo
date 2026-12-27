import type { PluginAgentCommandContext, PluginForkMenuContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import type { PluginForkMenuItemContribution } from "../types";
import {
  buildPluginForkMenuItems,
  isPluginForkMenuItemKey,
  pluginForkMenuItemKey,
  toPluginForkBoundary,
} from "./model";

function plugin(id: string, serverId: string, forkMenuItems: PluginForkMenuItemContribution[]) {
  return {
    id,
    serverId,
    locale: "en",
    forkMenuItems,
    i18n: { resolve: (text: unknown) => String(text) },
  };
}

const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };

const agentContext = {
  context: "agent",
  agent: { id: "agent-1" },
} as unknown as PluginAgentCommandContext;

describe("plugin fork menu items", () => {
  it("keys plugin items apart from Paseo's own targets", () => {
    const key = pluginForkMenuItemKey("toolkit", "branch");
    expect(key).toBe("plugin:toolkit/branch");
    expect(isPluginForkMenuItemKey(key)).toBe(true);
    expect(isPluginForkMenuItemKey("tab")).toBe(false);
    expect(isPluginForkMenuItemKey("workspace")).toBe(false);
  });

  it("hands plugins a frozen copy of the resolved boundary", () => {
    const boundary = toPluginForkBoundary({
      boundaryCursor: { epoch: "e1", seq: 42 },
      boundaryMessageId: "msg-1",
    });
    expect(boundary).toEqual({ cursor: { epoch: "e1", seq: 42 }, messageId: "msg-1" });
    expect(Object.isFrozen(boundary)).toBe(true);
    expect(Object.isFrozen(boundary.cursor)).toBe(true);
    expect(toPluginForkBoundary({ boundaryMessageId: "msg-2" })).toEqual({ messageId: "msg-2" });
  });

  it("lists the items of plugins on the agent's host in installation order", () => {
    const onSelect = () => {};
    const items = buildPluginForkMenuItems({
      plugins: [
        plugin("alpha", "host-a", [
          { id: "one", title: "One", onSelect },
          { id: "two", title: "Two", icon: "GitBranch", onSelect },
        ]),
        plugin("other-host", "host-b", [{ id: "skip", title: "Skip", onSelect }]),
        plugin("beta", "host-a", [{ id: "three", title: "Three", onSelect }]),
      ],
      serverId: "host-a",
      resolveContext: () => agentContext,
      navigation,
      unavailableMessage: "unavailable",
    });
    expect(items.map(({ key, title, icon }) => ({ key, title, icon: icon ?? null }))).toEqual([
      { key: "plugin:alpha/one", title: "One", icon: null },
      { key: "plugin:alpha/two", title: "Two", icon: "GitBranch" },
      { key: "plugin:beta/three", title: "Three", icon: null },
    ]);
  });

  it("runs onSelect with the agent context, the boundary, and host navigation", async () => {
    const onSelect = vi.fn<(context: PluginForkMenuContext) => void>();
    const [item] = buildPluginForkMenuItems({
      plugins: [plugin("alpha", "host-a", [{ id: "one", title: "One", onSelect }])],
      serverId: "host-a",
      resolveContext: () => agentContext,
      navigation,
      unavailableMessage: "unavailable",
    });
    const boundary = toPluginForkBoundary({ boundaryCursor: { epoch: "e1", seq: 7 } });
    await item?.run(boundary);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]).toMatchObject({
      context: "agent",
      agent: { id: "agent-1" },
      boundary: { cursor: { epoch: "e1", seq: 7 } },
      navigation,
    });
  });

  it("rejects without calling the plugin when the agent is gone", async () => {
    const onSelect = vi.fn();
    const [item] = buildPluginForkMenuItems({
      plugins: [plugin("alpha", "host-a", [{ id: "one", title: "One", onSelect }])],
      serverId: "host-a",
      resolveContext: () => null,
      navigation,
      unavailableMessage: "unavailable",
    });
    await expect(item?.run({ messageId: "msg-1" })).rejects.toThrow("unavailable");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("propagates a plugin's failure to the caller", async () => {
    const [item] = buildPluginForkMenuItems({
      plugins: [
        plugin("alpha", "host-a", [
          {
            id: "one",
            title: "One",
            onSelect: async () => {
              throw new Error("branch failed");
            },
          },
        ]),
      ],
      serverId: "host-a",
      resolveContext: () => agentContext,
      navigation,
      unavailableMessage: "unavailable",
    });
    await expect(item?.run({ messageId: "msg-1" })).rejects.toThrow("branch failed");
  });
});
