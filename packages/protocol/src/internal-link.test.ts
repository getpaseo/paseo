import { describe, expect, it } from "vitest";
import {
  buildInternalLink,
  buildInternalLinkRoute,
  isPaseoInternalLinkTarget,
  parseInternalLink,
  type PaseoInternalLinkTarget,
} from "./internal-link.js";

describe("internal Paseo links", () => {
  it("round-trips agent, workspace, and static top-level targets", () => {
    const cases: Array<{ target: PaseoInternalLinkTarget; link: string; route: string }> = [
      {
        target: { kind: "agent", serverId: "server/main", agentId: "agent 123" },
        link: "paseo://h/server%2Fmain/agent/agent%20123",
        route: "/h/server%2Fmain/agent/agent%20123",
      },
      {
        target: { kind: "workspace", serverId: "srv-1", workspaceId: "ws-42" },
        link: "paseo://h/srv-1/workspace/ws-42",
        route: "/h/srv-1/workspace/ws-42",
      },
      {
        target: {
          kind: "terminal",
          serverId: "srv-1",
          workspaceId: "ws-42",
          terminalId: "trm-9",
        },
        link: "paseo://h/srv-1/workspace/ws-42/terminal/trm-9",
        route: "/h/srv-1/workspace/ws-42",
      },
      {
        target: {
          kind: "file",
          serverId: "srv-1",
          workspaceId: "ws-42",
          path: "src/app.ts",
          lineStart: 12,
        },
        link: "paseo://h/srv-1/workspace/ws-42/file?path=src%2Fapp.ts&line=12",
        route: "/h/srv-1/workspace/ws-42",
      },
      {
        target: { kind: "route", route: "/settings" },
        link: "paseo://settings",
        route: "/settings",
      },
      {
        target: { kind: "route", route: "/settings/general" },
        link: "paseo://settings/general",
        route: "/settings/general",
      },
      {
        target: { kind: "route", route: "/settings/notifications" },
        link: "paseo://settings/notifications",
        route: "/settings/notifications",
      },
      {
        target: { kind: "route", route: "/sessions" },
        link: "paseo://sessions",
        route: "/sessions",
      },
      {
        target: { kind: "route", route: "/schedules" },
        link: "paseo://schedules",
        route: "/schedules",
      },
      {
        target: { kind: "route", route: "/open-project" },
        link: "paseo://open-project",
        route: "/open-project",
      },
      {
        target: { kind: "route", route: "/new" },
        link: "paseo://new",
        route: "/new",
      },
    ];

    for (const entry of cases) {
      expect(buildInternalLink(entry.target)).toBe(entry.link);
      expect(buildInternalLinkRoute(entry.target)).toBe(entry.route);
      expect(parseInternalLink(entry.link)).toEqual(entry.target);
      expect(isPaseoInternalLinkTarget(entry.target)).toBe(true);
    }
  });

  it("normalizes uppercase scheme, host, trailing slashes, and settings section casing", () => {
    expect(parseInternalLink("PASEO://SETTINGS/GENERAL/")).toEqual({
      kind: "route",
      route: "/settings/general",
    });
    expect(parseInternalLink("PASEO://SESSIONS/")).toEqual({
      kind: "route",
      route: "/sessions",
    });
    expect(parseInternalLink("PASEO://H/srv-1/agent/a-1")).toEqual({
      kind: "agent",
      serverId: "srv-1",
      agentId: "a-1",
    });
  });

  it("rejects Electron bundle origin, pairing links, query/hash mutations, and unknown routes", () => {
    const rejected = [
      "paseo://app/",
      "paseo://app/h/srv/agent/a1",
      "paseo://app/settings",
      "paseo://pair#offer=abc",
      "paseo://pair#connect=abc",
      "paseo://pair",
      "paseo://h/srv/agent/a1?message=hello",
      "paseo://h/srv/agent/a1#frag",
      "paseo://h/srv/agent/a1/extra",
      "paseo://h/srv/workspace/ws1?open=terminal:t1",
      "paseo://h/srv/unknown/id",
      "paseo://h/srv",
      "paseo://settings/unknown-section",
      "paseo://settings/general/extra",
      "paseo://new?dir=/tmp",
      "paseo://sessions/extra",
      "paseo://unknown",
      "paseo://user@settings",
      "paseo://settings:8080",
      "https://h/srv/agent/a1",
      "paseo://h/%E0%A4%A/agent/a1",
      "pa\tseo://settings",
      "paseo:\r\n//settings/general",
      "paseo://settings/general\u0000",
      " paseo://settings/general",
      "paseo://settings/general ",
      "not-a-url",
    ];

    for (const candidate of rejected) {
      expect(parseInternalLink(candidate), `expected null for ${candidate}`).toBeNull();
    }
  });

  it("validates runtime target payloads with isPaseoInternalLinkTarget", () => {
    expect(isPaseoInternalLinkTarget(null)).toBe(false);
    expect(isPaseoInternalLinkTarget({})).toBe(false);
    expect(isPaseoInternalLinkTarget({ kind: "agent", serverId: "", agentId: "a" })).toBe(false);
    expect(isPaseoInternalLinkTarget({ kind: "workspace", serverId: "s", workspaceId: " " })).toBe(
      false,
    );
    expect(isPaseoInternalLinkTarget({ kind: "route", route: "/pair" })).toBe(false);
    expect(isPaseoInternalLinkTarget({ kind: "route", route: "/settings/evil" })).toBe(false);
  });
});
