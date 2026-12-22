import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsPresentation } from "@/navigation/settings-presentation/model";
import { parseSettingsHostServerIdFromPathname } from "@/utils/host-routes";
import { openSettingsSearchItem } from "./open";
import {
  clearSettingsRevealIfMatches,
  getPendingSettingsReveal,
  matchesRevealPage,
  matchesRevealTarget,
  requestSettingsReveal,
  type SettingsRevealRequest,
} from "./reveal";
import type { SettingsSearchItem } from "./search";

afterEach(() => {
  requestSettingsReveal(null);
  vi.useRealTimers();
});

describe("settings reveal", () => {
  it("expires a pending request on its own even if its page never mounts", () => {
    vi.useFakeTimers();
    const request: SettingsRevealRequest = {
      page: { scope: "host", section: "voice", serverId: "srv_a" },
      match: { kind: "id", id: "voice.site.dictation.stt" },
    };
    requestSettingsReveal(request);
    expect(getPendingSettingsReveal()).toBe(request);

    vi.advanceTimersByTime(10_000);
    expect(getPendingSettingsReveal()).toBeNull();
  });

  it("cancels only the matching request and never clears a newer one", () => {
    const first: SettingsRevealRequest = {
      page: { scope: "app", section: "appearance" },
      match: { kind: "label", label: "Code size" },
    };
    const second: SettingsRevealRequest = {
      page: { scope: "app", section: "chat" },
      match: { kind: "label", label: "Default send" },
    };
    requestSettingsReveal(first);
    requestSettingsReveal(second);
    clearSettingsRevealIfMatches(first);
    expect(getPendingSettingsReveal()).toBe(second);
    clearSettingsRevealIfMatches(second);
    expect(getPendingSettingsReveal()).toBeNull();
  });

  it("clears a pending reveal request when leaving Settings", () => {
    const presentation = createSettingsPresentation();
    presentation.enterRoute({ key: "k1", pathname: "/settings/appearance" }, "srv_a");
    requestSettingsReveal({
      page: { scope: "host", section: "voice", serverId: "srv_a" },
      match: { kind: "id", id: "voice.dictation.enabled" },
    });
    expect(getPendingSettingsReveal()).not.toBeNull();

    presentation.enterRoute({ key: "k2", pathname: "/h/srv_a" }, "srv_a");
    expect(getPendingSettingsReveal()).toBeNull();
  });

  it("scopes host reveal requests to the specific serverId", () => {
    expect(
      matchesRevealPage(
        { scope: "host", section: "voice", serverId: "srv_a" },
        { scope: "host", section: "voice", serverId: "srv_a" },
      ),
    ).toBe(true);
    expect(
      matchesRevealPage(
        { scope: "host", section: "voice", serverId: "srv_a" },
        { scope: "host", section: "voice", serverId: "srv_b" },
      ),
    ).toBe(false);
  });

  it("matches stable ids without colliding with translated labels", () => {
    expect(
      matchesRevealTarget(
        { kind: "id", id: "voice.site.dictation.stt" },
        "音声入力",
        "voice.site.dictation.stt",
      ),
    ).toBe(true);
    expect(
      matchesRevealTarget(
        { kind: "id", id: "voice.site.dictation.stt" },
        "音声入力",
        "voice.dictation.enabled",
      ),
    ).toBe(false);
  });

  it("includes serverId and expandGroupId when opening a host search item", () => {
    const routes: string[] = [];
    const item: SettingsSearchItem = {
      id: "host/tools/settings.host.tools.groups.schedules.title",
      page: { scope: "host", section: "tools" },
      title: "Schedules",
      pageTitle: "Tools & prompts",
      icon: () => null,
      revealMatch: { kind: "label", label: "Schedules" },
      expandGroupId: "host.tools.groups",
      keywords: [],
    };
    openSettingsSearchItem(item, "srv_host_1", (route) => routes.push(route));
    expect(routes).toEqual(["/settings/hosts/srv_host_1/tools"]);
    expect(getPendingSettingsReveal()).toEqual({
      page: { scope: "host", section: "tools", serverId: "srv_host_1" },
      match: { kind: "label", label: "Schedules" },
      expandGroupId: "host.tools.groups",
    });

    routes.length = 0;
    openSettingsSearchItem(item, "srv_host_1", (route) => routes.push(route), {
      scope: "host",
      section: "tools",
      serverId: "srv_host_1",
    });
    expect(routes).toEqual([]);
    expect(getPendingSettingsReveal()).toEqual({
      page: { scope: "host", section: "tools", serverId: "srv_host_1" },
      match: { kind: "label", label: "Schedules" },
      expandGroupId: "host.tools.groups",
    });
  });

  it("parses the host serverId from Settings host pathnames", () => {
    expect(parseSettingsHostServerIdFromPathname("/settings/hosts/srv_a/voice")).toBe("srv_a");
    expect(parseSettingsHostServerIdFromPathname("/settings/hosts/srv%20b/projects/p1")).toBe(
      "srv b",
    );
    expect(parseSettingsHostServerIdFromPathname("/settings/appearance")).toBeNull();
  });
});
