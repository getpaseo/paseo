import { describe, expect, it } from "vitest";
import {
  initialNavigationRoute,
  InternalNavigationInbox,
  parseInternalLinkFromArgv,
} from "./agent-navigation.js";

describe("desktop internal navigation", () => {
  it("finds navigable paseo:// links among Electron launch arguments", () => {
    expect(
      parseInternalLinkFromArgv([
        "/Applications/Paseo.app/Contents/MacOS/Paseo",
        "--no-sandbox",
        "paseo://h/server-1/agent/agent-2",
      ]),
    ).toEqual({ kind: "agent", serverId: "server-1", agentId: "agent-2" });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://h/server-1/workspace/ws-3"])).toEqual({
      kind: "workspace",
      serverId: "server-1",
      workspaceId: "ws-3",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://settings/general"])).toEqual({
      kind: "route",
      route: "/settings/general",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://pair#offer=secret"])).toBeNull();
  });

  it("hands plugin launches to the renderer for validation on cold and warm starts", () => {
    const target = parseInternalLinkFromArgv([
      "paseo",
      "paseo://h/server-1/plugin/bots/surface/bot?foo=ignored",
      "paseo://h/server-1/plugin/bots/surface/bot?param.botId=bot%202",
    ]);
    expect(target).toEqual({
      kind: "plugin-surface",
      serverId: "server-1",
      pluginId: "bots",
      surfaceKind: "surface",
      surfaceId: "bot",
      params: { botId: "bot 2" },
    });
    if (!target) throw new Error("Missing plugin target");
    expect(initialNavigationRoute(target)).toBeNull();
    expect(initialNavigationRoute({ kind: "route", route: "/new" })).toBe("/new");
    const inbox = new InternalNavigationInbox();
    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.deliverOrQueue(7, target)).toEqual(target);
  });

  it("holds navigation until the existing renderer is ready", () => {
    const inbox = new InternalNavigationInbox();
    const target = { kind: "agent" as const, serverId: "server-1", agentId: "agent-2" };

    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.deliverOrQueue(7, target)).toEqual(target);
  });

  it("returns only the newest navigation queued during startup", () => {
    const inbox = new InternalNavigationInbox();

    inbox.deliverOrQueue(7, { kind: "agent", serverId: "server-1", agentId: "agent-1" });
    inbox.deliverOrQueue(7, { kind: "route", route: "/sessions" });

    expect(inbox.windowReady(7)).toEqual({ kind: "route", route: "/sessions" });
    expect(inbox.windowReady(7)).toBeNull();
  });
});
