import { describe, expect, it } from "vitest";
import type { RegisteredAction } from "@/actions";
import { createPluginOwnerOrder } from "./owner-order";

function action(
  id: string,
  owners: readonly (string | null)[],
  context: RegisteredAction["context"] = "global",
): RegisteredAction {
  return { id, title: id, context, owners };
}

function order(input: {
  activeHost?: string | null;
  preferred?: Record<string, string>;
  online?: readonly string[];
}) {
  const online = new Set(input.online ?? ["laptop", "desktop", "server"]);
  return createPluginOwnerOrder({
    getActiveHost: () => input.activeHost ?? null,
    getPreferredHost: (pluginId) => input.preferred?.[pluginId] ?? null,
    isOnline: (serverId) => online.has(serverId),
  });
}

const OPEN = "plugin-inbox/open";

describe("createPluginOwnerOrder", () => {
  it("leaves core actions to every owner", () => {
    const core = action("paseo/theme.cycle", [null]);
    expect(order({ activeHost: "laptop" })(core)).toEqual([null]);
  });

  it("runs a global action on the active host first", () => {
    const rule = order({ activeHost: "desktop", preferred: { inbox: "laptop" } });
    expect(rule(action(OPEN, ["laptop", "desktop"]))).toEqual(["desktop", "laptop"]);
  });

  it("falls back to the preferred host, then the first online one, for a global action", () => {
    const rule = order({ activeHost: "server", preferred: { inbox: "desktop" } });
    expect(rule(action(OPEN, ["laptop", "desktop"]))).toEqual(["desktop", "laptop"]);
  });

  it("skips offline hosts, so disconnecting one leaves the action on the other", () => {
    const rule = order({ activeHost: "laptop", online: ["desktop"] });
    expect(rule(action(OPEN, ["laptop", "desktop"]))).toEqual(["desktop"]);
  });

  it("runs workspace and agent actions on the active host only", () => {
    const rule = order({ activeHost: "server", preferred: { inbox: "laptop" } });
    expect(rule(action("plugin-inbox/archive", ["laptop", "desktop"], "workspace"))).toEqual([]);
    expect(
      order({ activeHost: "desktop" })(
        action("plugin-inbox/reply", ["laptop", "desktop"], "agent"),
      ),
    ).toEqual(["desktop"]);
  });
});
