import { describe, expect, it } from "vitest";
import {
  buildHostAgentDetailRoute,
  buildHostRootRoute,
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  buildNewWorkspaceRoute,
  resolveKnownHostRoute,
  buildProjectSettingsRoute,
  buildProjectsSettingsRoute,
  decodeFilePathFromPathSegment,
  decodeWorkspaceIdFromPathSegment,
  encodeFilePathForPathSegment,
  encodeWorkspaceIdForPathSegment,
  buildClientHostSettingsRoute,
  isSettingsSectionSlug,
  normalizeHostSectionSlug,
  normalizeSettingsSectionSlug,
  normalizeProjectSettingsRouteId,
  buildProviderSettingsRoute,
  agentProfileIdFromRouteSegment,
  buildAgentProfileSettingsRoute,
  parseHostAgentRouteFromPathname,
  parseHostWorkspaceOpenIntentFromPathname,
  parseHostWorkspaceRouteFromPathname,
  parseWorkspaceOpenIntent,
  stripHostWorkspaceRouteEchoSearch,
} from "./host-routes";

describe("parseHostAgentRouteFromPathname", () => {
  it("continues parsing detail routes", () => {
    expect(parseHostAgentRouteFromPathname("/h/local/agent/abc123")).toEqual({
      serverId: "local",
      agentId: "abc123",
    });
  });
});

describe("workspace route parsing", () => {
  it("keeps URL-safe workspace IDs unencoded", () => {
    expect(encodeWorkspaceIdForPathSegment("164")).toBe("164");
    expect(decodeWorkspaceIdFromPathSegment("164")).toBe("164");
    expect(decodeWorkspaceIdFromPathSegment("wks_10b3479c955fcc4c")).toBe("wks_10b3479c955fcc4c");
  });

  it("encodes non-URL-safe workspace IDs as base64url", () => {
    expect(encodeWorkspaceIdForPathSegment("/tmp/repo")).toBe("b64_L3RtcC9yZXBv");
    expect(decodeWorkspaceIdFromPathSegment("L3RtcC9yZXBv")).toBe("/tmp/repo");
  });

  it("decodes non-canonical base64url workspace IDs used by older links", () => {
    expect(decodeWorkspaceIdFromPathSegment("L2hvbWUvdXNlci9kZXYvcGFzZW8")).toBe(
      "/home/user/dev/paseo",
    );
  });

  it("encodes file paths as base64url (no padding)", () => {
    const encoded = encodeFilePathForPathSegment("src/index.ts");
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeFilePathFromPathSegment(encoded)).toBe("src/index.ts");
  });

  it("parses workspace route with a plain workspace id", () => {
    expect(parseHostWorkspaceRouteFromPathname("/h/local/workspace/164")).toEqual({
      serverId: "local",
      workspaceId: "164",
    });
  });

  it("parses workspace route with legacy base64 path", () => {
    expect(parseHostWorkspaceRouteFromPathname("/h/local/workspace/L3RtcC9yZXBv")).toEqual({
      serverId: "local",
      workspaceId: "/tmp/repo",
    });
  });

  it("does not treat /tab routes as valid workspace routes", () => {
    expect(
      parseHostWorkspaceRouteFromPathname("/h/local/workspace/L3RtcC9yZXBv/tab/draft_abc123"),
    ).toBeNull();
  });

  it("builds plain workspace routes for URL-safe ids", () => {
    expect(buildHostWorkspaceRoute("local", "164")).toBe("/h/local/workspace/164");
  });

  it("builds base64url workspace routes for legacy paths", () => {
    expect(buildHostWorkspaceRoute("local", "/tmp/repo")).toBe(
      "/h/local/workspace/b64_L3RtcC9yZXBv",
    );
  });

  it("builds host root routes", () => {
    expect(buildHostRootRoute("local")).toBe("/h/local");
  });

  it("parses workspace open intent from pathname query", () => {
    expect(
      parseHostWorkspaceOpenIntentFromPathname("/h/local/workspace/164?open=agent%3Aagent-1"),
    ).toEqual({
      kind: "agent",
      agentId: "agent-1",
    });
    expect(parseWorkspaceOpenIntent("terminal:term-1")).toEqual({
      kind: "terminal",
      terminalId: "term-1",
    });
    expect(parseWorkspaceOpenIntent("draft:new")).toEqual({
      kind: "draft",
      draftId: "new",
    });
    expect(parseWorkspaceOpenIntent("file:c3JjL2luZGV4LnRz")).toEqual({
      kind: "file",
      path: "src/index.ts",
    });
    expect(parseWorkspaceOpenIntent("setup:L3RtcC9yZXBv")).toEqual({
      kind: "setup",
      workspaceId: "/tmp/repo",
    });
  });

  it("uses the plain workspace route when workspace context is provided", () => {
    expect(buildHostAgentDetailRoute("local", "agent-1", "164")).toBe(
      "/h/local/workspace/164?open=agent%3Aagent-1",
    );
  });

  it("builds workspace routes with a one-shot open intent", () => {
    expect(buildHostWorkspaceOpenRoute("local", "164", "draft:new")).toBe(
      "/h/local/workspace/164?open=draft%3Anew",
    );
  });

  it("strips route params repeated as workspace route search params", () => {
    expect(
      stripHostWorkspaceRouteEchoSearch(
        "/h/local/workspace/164?serverId=local&workspaceId=164&open=agent%3Aagent-1#pane",
      ),
    ).toBe("/h/local/workspace/164?open=agent%3Aagent-1#pane");
  });

  it("keeps non-route workspace search params", () => {
    expect(stripHostWorkspaceRouteEchoSearch("/h/local/workspace/164?workspaceId=other")).toBe(
      "/h/local/workspace/164?workspaceId=other",
    );
  });

  it("strips the React Navigation nested pop hint from workspace route search params", () => {
    expect(stripHostWorkspaceRouteEchoSearch("/h/local/workspace/164?pop=true")).toBe(
      "/h/local/workspace/164",
    );
    expect(
      stripHostWorkspaceRouteEchoSearch("/h/local/workspace/164?pop=true&open=agent%3Aagent-1"),
    ).toBe("/h/local/workspace/164?open=agent%3Aagent-1");
  });

  it("keeps non-navigation pop search params", () => {
    expect(stripHostWorkspaceRouteEchoSearch("/h/local/workspace/164?pop=false")).toBe(
      "/h/local/workspace/164?pop=false",
    );
    expect(stripHostWorkspaceRouteEchoSearch("/new?pop=true")).toBe("/new?pop=true");
  });

  it("strips encoded workspace route echoes", () => {
    expect(
      stripHostWorkspaceRouteEchoSearch(
        "/h/local/workspace/b64_L3RtcC9yZXBv?workspaceId=%2Ftmp%2Frepo",
      ),
    ).toBe("/h/local/workspace/b64_L3RtcC9yZXBv");
  });

  it("round-trips URL-safe IDs through encode/decode", () => {
    const ids = ["1", "40", "164", "9999", "workspace-1", "opaque_id.v2~test"];
    for (const id of ids) {
      const encoded = encodeWorkspaceIdForPathSegment(id);
      const decoded = decodeWorkspaceIdFromPathSegment(encoded);
      expect(decoded).toBe(id);
    }
  });

  it("round-trips opaque IDs with reserved characters through base64 encoding", () => {
    const id = "  team/setup:id#1  ";
    const encoded = encodeWorkspaceIdForPathSegment(id);
    expect(encoded).toBe("b64_dGVhbS9zZXR1cDppZCMx");
    expect(decodeWorkspaceIdFromPathSegment(encoded)).toBe("team/setup:id#1");
  });
});

describe("projects settings routes", () => {
  it("buildProjectsSettingsRoute scopes the list to a host", () => {
    expect(buildProjectsSettingsRoute("host a")).toBe("/settings/hosts/host%20a/projects");
  });

  it("buildProjectSettingsRoute addresses a host-local project id", () => {
    expect(buildProjectSettingsRoute("host a", "project/1")).toBe(
      "/settings/hosts/host%20a/projects/project%2F1",
    );
  });

  it("keeps route ids opaque", () => {
    expect(normalizeProjectSettingsRouteId("project%2F1")).toBe("project%2F1");
  });
});

describe("provider settings routes", () => {
  it("buildProviderSettingsRoute addresses one provider on a host", () => {
    expect(buildProviderSettingsRoute("host a", "acp/gemini")).toBe(
      "/settings/hosts/host%20a/providers/acp%2Fgemini",
    );
  });
});

describe("agent profile settings routes", () => {
  it("encodes a migrated profile id so that one decode returns it", () => {
    expect(
      buildAgentProfileSettingsRoute("host a", "legacy_favorite:pi:anthropic%2Fopus-5.5"),
    ).toBe("/settings/hosts/host%20a/agent-profiles/legacy_favorite%3Api%3Aanthropic%252Fopus-5.5");
  });

  // A path segment that is empty, "." or ".." is navigation, so these ids are escaped.
  it.each(["", ".", "..", "~", "~..", "new", "index", "%2e%2e"])(
    "gives the stored id %j a segment of its own that reads back as the id",
    (profileId) => {
      const route = buildAgentProfileSettingsRoute("host", profileId);
      const segment = decodeURIComponent(
        route.slice("/settings/hosts/host/agent-profiles/".length),
      );

      expect(["", ".", ".."]).not.toContain(segment);
      expect(agentProfileIdFromRouteSegment(segment)).toBe(profileId);
    },
  );

  it("addresses the profile that has not been saved yet", () => {
    expect(buildAgentProfileSettingsRoute("host a", null)).toBe(
      "/settings/hosts/host%20a/new-agent-profile",
    );
  });
});

describe("global routes", () => {
  it("buildNewWorkspaceRoute returns the all-host New Workspace route", () => {
    expect(buildNewWorkspaceRoute()).toBe("/new");
  });

  it("buildNewWorkspaceRoute accepts an initial host", () => {
    expect(buildNewWorkspaceRoute({ serverId: "local" })).toBe("/new?serverId=local");
  });

  it("buildNewWorkspaceRoute accepts initial project context", () => {
    expect(
      buildNewWorkspaceRoute({
        serverId: "local",
        sourceDirectory: "/repo/project",
        displayName: "Project",
        projectId: "project-1",
      }),
    ).toBe("/new?serverId=local&dir=%2Frepo%2Fproject&name=Project&projectId=project-1");
  });

  it("buildNewWorkspaceRoute carries a draft context id", () => {
    expect(
      buildNewWorkspaceRoute({
        serverId: "local",
        sourceDirectory: "/repo/project",
        draftId: "draft-1",
      }),
    ).toBe("/new?serverId=local&dir=%2Frepo%2Fproject&draftId=draft-1");
  });

  it("buildNewWorkspaceRoute starts with no project", () => {
    expect(buildNewWorkspaceRoute({ serverId: "local", noProject: true })).toBe(
      "/new?serverId=local&noProject=1",
    );
    expect(buildNewWorkspaceRoute({ serverId: "local", noProject: false })).toBe(
      "/new?serverId=local",
    );
  });
});

describe("host settings section slugs", () => {
  it("keeps current host settings sections", () => {
    expect(normalizeHostSectionSlug("providers")).toBe("providers");
    expect(normalizeHostSectionSlug("agent-profiles")).toBe("agent-profiles");
    expect(normalizeHostSectionSlug("tools")).toBe("tools");
    expect(normalizeHostSectionSlug("projects")).toBe("projects");
    expect(normalizeHostSectionSlug("workspaces")).toBe("workspaces");
    expect(normalizeHostSectionSlug("voice")).toBe("voice");
    expect(normalizeHostSectionSlug("usage")).toBe("usage");
    expect(normalizeHostSectionSlug("terminals")).toBe("terminals");
    expect(normalizeHostSectionSlug("plugins")).toBe("plugins");
    expect(normalizeHostSectionSlug("devices")).toBe("devices");
    expect(normalizeHostSectionSlug("daemon")).toBe("daemon");
  });

  it("maps old host settings sections to their new names", () => {
    expect(normalizeHostSectionSlug("pair-device")).toBe("devices");
    expect(normalizeHostSectionSlug("agents")).toBe("tools");
    expect(normalizeHostSectionSlug("orchestration")).toBe("tools");
    expect(normalizeHostSectionSlug("metadata")).toBe("workspaces");
    expect(normalizeHostSectionSlug("host")).toBe("daemon");
  });
});

describe("settings section slugs", () => {
  it("includes consolidated app settings sections", () => {
    expect(isSettingsSectionSlug("general")).toBe(true);
    expect(isSettingsSectionSlug("hosts")).toBe(true);
    expect(isSettingsSectionSlug("chat")).toBe(true);
    expect(isSettingsSectionSlug("notifications")).toBe(true);
    expect(isSettingsSectionSlug("about")).toBe(true);
    expect(buildClientHostSettingsRoute("host a")).toBe("/settings/device-hosts/host%20a");
  });

  it("maps legacy app settings sections to their consolidated sections", () => {
    expect(normalizeSettingsSectionSlug("terminal")).toBe("chat");
    expect(normalizeSettingsSectionSlug("browser")).toBe("chat");
    expect(normalizeSettingsSectionSlug("editor")).toBe("chat");
    expect(normalizeSettingsSectionSlug("files")).toBe("chat");
    expect(normalizeSettingsSectionSlug("integrations")).toBe("general");
    expect(normalizeSettingsSectionSlug("permissions")).toBe("notifications");
    expect(normalizeSettingsSectionSlug("diagnostics")).toBe("about");
  });

  it("no longer treats daemon as a valid app-level settings section", () => {
    expect(isSettingsSectionSlug("daemon")).toBe(false);
  });
});

describe("resolveKnownHostRoute", () => {
  it("renders when the route host is still saved", () => {
    expect(
      resolveKnownHostRoute({
        routeServerId: "srv-current",
        hosts: [{ serverId: "srv-current" }, { serverId: "srv-next" }],
      }),
    ).toEqual({ kind: "render" });
  });

  it("sends removed host routes to the new workspace screen for a saved host", () => {
    expect(
      resolveKnownHostRoute({
        routeServerId: "srv-removed",
        hosts: [{ serverId: "srv-next" }],
      }),
    ).toEqual({ kind: "redirect", href: buildNewWorkspaceRoute({ serverId: "srv-next" }) });
  });

  it("sends host routes to welcome when no hosts are saved", () => {
    expect(
      resolveKnownHostRoute({
        routeServerId: "srv-removed",
        hosts: [],
      }),
    ).toEqual({ kind: "redirect", href: "/welcome" });
  });
});
