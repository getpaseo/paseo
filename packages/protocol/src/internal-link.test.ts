import { describe, expect, it } from "vitest";
import {
  buildInternalLink,
  buildInternalLinkRoute,
  isPaseoInternalLinkTarget,
  parseInternalLink,
  type PaseoInternalLinkTarget,
} from "./internal-link.js";

describe("internal Paseo links", () => {
  it("round-trips internal link targets", () => {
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
          kind: "plugin-surface",
          serverId: "my host",
          pluginId: "bots",
          surfaceKind: "surface",
          surfaceId: "bot #1",
          params: { tab: "a+b & c", botId: "42" },
        },
        link: "paseo://h/my%20host/plugin/bots/surface/bot%20%231?param.botId=42&param.tab=a%2Bb%20%26%20c",
        route:
          "/h/my%20host/plugin/bots/surface/bot%20%231?param.botId=42&param.tab=a%2Bb%20%26%20c",
      },
      {
        target: {
          kind: "plugin-surface",
          serverId: "srv",
          pluginId: "bots",
          surfaceKind: "sidebar",
          surfaceId: "inbox",
        },
        link: "paseo://h/srv/plugin/bots/sidebar/inbox",
        route: "/h/srv/plugin/bots/sidebar/inbox",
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

describe("plugin surfaces", () => {
  const target = {
    kind: "plugin-surface",
    serverId: "srv",
    pluginId: "bots",
    surfaceKind: "surface",
    surfaceId: "bot",
  } as const;
  const link = "paseo://h/srv/plugin/bots/surface/bot";

  it("accepts the inclusive limits and omits empty queries", () => {
    const params = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [String(i).padStart(64, "_"), "a".repeat(256)]),
    );
    expect(parseInternalLink(buildInternalLink({ ...target, params }))).toEqual({
      ...target,
      params,
    });
    expect(buildInternalLink({ ...target, params: {} })).toBe(link);
    expect(parseInternalLink(link + "?param.a.b-c_d=one+two&param.empty=")).toEqual({
      ...target,
      params: { "a.b-c_d": "one two", empty: "" },
    });
  });

  it("rejects invalid parameters in both URLs and runtime payloads", () => {
    for (const params of [
      { "": "v" },
      { "a b": "v" },
      { ["a".repeat(65)]: "v" },
      { ["__proto__"]: "v" },
      { prototype: "v" },
      { constructor: "v" },
      { x: "v".repeat(257) },
      { x: "a\nb" },
      { x: "\u007f" },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [String(i), "v"])),
    ]) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) query.append("param." + key, value);
      expect(parseInternalLink(link + "?" + query)).toBeNull();
      expect(isPaseoInternalLinkTarget({ ...target, params })).toBe(false);
      expect(() => buildInternalLinkRoute({ ...target, params })).toThrow();
    }
  });

  it("rejects malformed runtime records and inherited parameters", () => {
    expect(isPaseoInternalLinkTarget(Object.create(target))).toBe(false);
    for (const params of [
      null,
      [],
      "x",
      { x: 1 },
      Object.create({ x: "v" }),
      Object.defineProperty({}, "__proto__", { value: "v" }),
      { [Symbol("key")]: "v" },
    ]) {
      expect(isPaseoInternalLinkTarget({ ...target, params })).toBe(false);
    }
    for (const fields of [
      { serverId: " " },
      { pluginId: ".." },
      { surfaceId: "../secret" },
      { surfaceId: "\n" },
      { surfaceKind: "settings" },
    ]) {
      expect(isPaseoInternalLinkTarget({ ...target, ...fields })).toBe(false);
    }
  });

  it("rejects ambiguous queries, traversal, malformed paths and URL authority overrides", () => {
    for (const candidate of [
      link + "?foo=bar",
      link + "?param.x=1&other=2",
      link + "?param.x=1&param.%78=2",
      link + "?param.x=1#frag",
      link + "?param.x=one\ntwo",
      link.replace("//h", "//user:pass@h"),
      link.replace("//h", "//h:1234"),
      link.replace("/srv/", "//"),
      link.replace("/bots/", "/%20/"),
      link.replace("/bots/", "/other/%2E%2e/bots/"),
      link.replace("/surface/", "/settings/"),
      link + "/extra",
      link + "%00",
      link + "%09",
      link + "%E0%A4",
      link + "%2F..%2Fprivate",
      link + "%5C..%5Cprivate",
      "paseo://h/srv/agent/id?param.x=1",
      "paseo://h/srv/workspace/id?param.x=1",
      "paseo://settings/general?param.x=1",
      "paseo://app/h/srv/plugin/bots/surface/bot",
      "paseo://pair/h/srv/plugin/bots/surface/bot",
    ]) {
      expect(parseInternalLink(candidate), candidate).toBeNull();
    }
  });
});
