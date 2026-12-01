import { describe, expect, test } from "vitest";
import { PASEO_BROWSER_PROFILE_PARTITION } from "../browser-profile.js";
import { getHostBrowserProxyPartition } from "../browser-proxy/partition.js";
import {
  getPaseoBrowserIdForWebContents,
  getPaseoBrowserWorkspaceId,
  isPaseoBrowserWebviewAttach,
  preparePaseoBrowserWebContents,
  registerAttachedPaseoBrowser,
  retirePristineGuest,
  trackBrowserGuestCommits,
  unregisterPaseoBrowser,
  unregisterPaseoBrowserFromHost,
} from "./index.js";

class FakeRenderer {
  public constructor(public readonly id: number) {}

  public isDestroyed(): boolean {
    return false;
  }
}

class FakeBrowserGuest {
  private destroyedListener: (() => void) | null = null;
  private destroyed = false;

  public constructor(
    public readonly id: number,
    public readonly hostWebContents: FakeRenderer,
    public readonly session: object,
  ) {}

  public isDestroyed(): boolean {
    return this.destroyed;
  }

  public once(event: "destroyed", listener: () => void): void {
    expect(event).toBe("destroyed");
    this.destroyedListener = listener;
  }

  public destroy(): void {
    this.destroyed = true;
    this.destroyedListener?.();
  }
}

describe("browser webview attachment", () => {
  test("accepts only allowed URLs on the shared profile or registered host proxy partitions", () => {
    const hostPartition = getHostBrowserProxyPartition("remote-host-a");
    const unregisteredHostPartition = getHostBrowserProxyPartition("remote-host-b");
    const isAllowedHostPartition = (partition: string) => partition === hostPartition;

    expect(
      isPaseoBrowserWebviewAttach({
        src: "https://example.com",
        partition: PASEO_BROWSER_PROFILE_PARTITION,
        isAllowedHostPartition,
      }),
    ).toBe(true);
    expect(
      isPaseoBrowserWebviewAttach({
        src: "http://localhost:3000",
        partition: hostPartition,
        isAllowedHostPartition,
      }),
    ).toBe(true);
    expect(
      isPaseoBrowserWebviewAttach({
        src: "http://localhost:3000",
        partition: unregisteredHostPartition,
        isAllowedHostPartition,
      }),
    ).toBe(false);
    expect(
      isPaseoBrowserWebviewAttach({
        src: "https://example.com",
        partition: "persist:paseo-browser-tab-a",
        isAllowedHostPartition,
      }),
    ).toBe(false);
    expect(
      isPaseoBrowserWebviewAttach({
        src: "https://example.com",
        partition: "persist:foreign",
        isAllowedHostPartition,
      }),
    ).toBe(false);
  });

  test("registers a guest attached to an allowed host proxy session", () => {
    const hostPartition = getHostBrowserProxyPartition("remote-host-a");
    const proxiedSession = {};
    const renderer = new FakeRenderer(9);
    const guest = new FakeBrowserGuest(901, renderer, proxiedSession);

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-proxied",
      workspaceId: "workspace-remote",
      webContentsId: guest.id,
      sender: renderer,
      partition: hostPartition,
      sessionFromPartition: (partition) => (partition === hostPartition ? proxiedSession : {}),
      isAllowedHostSession: (session) => session === proxiedSession,
      findWebContents: () => guest,
    });

    expect(registered).toBe(true);
    expect(getPaseoBrowserIdForWebContents(guest)).toBe("browser-proxied");
    unregisterPaseoBrowser("browser-proxied");
  });

  test("admits only complete lowercase named profile partitions on allowed URLs", () => {
    const valid = "persist:paseo-profile-work";
    for (const partition of [valid, `persist:paseo-profile-${"a".repeat(48)}`]) {
      expect(isPaseoBrowserWebviewAttach({ src: "about:blank", partition })).toBe(true);
    }
    expect(isPaseoBrowserWebviewAttach({ src: "file:///tmp/local", partition: valid })).toBe(false);
    for (const partition of [
      undefined,
      "persist:paseo-profile-default",
      `persist:paseo-profile-${"a".repeat(49)}`,
      "persist:paseo-profile-Work",
      `${valid}-`,
      `${valid}\n`,
      "persist:paseo-profile-a--b",
      "persist:paseo-shared-work",
    ]) {
      expect(isPaseoBrowserWebviewAttach({ src: "https://example.com", partition })).toBe(false);
    }
  });

  test("binds explicit browser identity to the renderer that hosts the guest", () => {
    const profileSession = {};
    const renderer = new FakeRenderer(1);
    const guest = new FakeBrowserGuest(101, renderer, profileSession);

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-a",
      workspaceId: "workspace-a",
      webContentsId: guest.id,
      sender: renderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: () => guest,
    });

    expect(registered).toBe(true);
    expect(getPaseoBrowserIdForWebContents(guest)).toBe("browser-a");
    expect(getPaseoBrowserWorkspaceId("browser-a")).toBe("workspace-a");
    unregisterPaseoBrowser("browser-a");
  });

  test("rejects a guest hosted by another renderer", () => {
    const profileSession = {};
    const owner = new FakeRenderer(1);
    const claimant = new FakeRenderer(2);
    const guest = new FakeBrowserGuest(201, owner, profileSession);

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-rejected-owner",
      workspaceId: "workspace-a",
      webContentsId: guest.id,
      sender: claimant,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: () => guest,
    });

    expect(registered).toBe(false);
    expect(getPaseoBrowserIdForWebContents(guest)).toBeNull();
  });

  test("rejects a guest whose session differs from its claimed scoped partition", () => {
    const profileSession = {};
    const renderer = new FakeRenderer(1);
    const guest = new FakeBrowserGuest(301, renderer, {});

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-rejected-profile",
      workspaceId: "workspace-a",
      webContentsId: guest.id,
      sender: renderer,
      partition: "persist:paseo-profile-work",
      sessionFromPartition: () => profileSession,
      findWebContents: () => guest,
    });

    expect(registered).toBe(false);
    expect(getPaseoBrowserIdForWebContents(guest)).toBeNull();
  });

  test("concurrent windows cannot swap browser identities", () => {
    const profileSession = {};
    const firstRenderer = new FakeRenderer(1);
    const secondRenderer = new FakeRenderer(2);
    const firstGuest = new FakeBrowserGuest(401, firstRenderer, profileSession);
    const secondGuest = new FakeBrowserGuest(402, secondRenderer, profileSession);
    const guests = new Map([
      [firstGuest.id, firstGuest],
      [secondGuest.id, secondGuest],
    ]);

    registerAttachedPaseoBrowser({
      browserId: "browser-second",
      workspaceId: "workspace-second",
      webContentsId: secondGuest.id,
      sender: secondRenderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: (id) => guests.get(id) ?? null,
    });
    registerAttachedPaseoBrowser({
      browserId: "browser-first",
      workspaceId: "workspace-first",
      webContentsId: firstGuest.id,
      sender: firstRenderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: (id) => guests.get(id) ?? null,
    });

    expect(getPaseoBrowserIdForWebContents(firstGuest)).toBe("browser-first");
    expect(getPaseoBrowserIdForWebContents(secondGuest)).toBe("browser-second");
    unregisterPaseoBrowser("browser-first");
    unregisterPaseoBrowser("browser-second");
  });

  test("unregisters the same browser only from its requesting host", () => {
    const profileSession = {};
    const firstRenderer = new FakeRenderer(11);
    const secondRenderer = new FakeRenderer(22);
    const firstGuest = new FakeBrowserGuest(501, firstRenderer, profileSession);
    const secondGuest = new FakeBrowserGuest(502, secondRenderer, profileSession);

    for (const [renderer, guest] of [
      [firstRenderer, firstGuest],
      [secondRenderer, secondGuest],
    ] as const) {
      registerAttachedPaseoBrowser({
        browserId: "browser-shared-hosts",
        workspaceId: "workspace-shared",
        webContentsId: guest.id,
        sender: renderer,
        partition: PASEO_BROWSER_PROFILE_PARTITION,
        sessionFromPartition: () => profileSession,
        findWebContents: () => guest,
      });
    }

    unregisterPaseoBrowserFromHost(firstRenderer.id, "browser-shared-hosts");

    expect(getPaseoBrowserIdForWebContents(firstGuest)).toBeNull();
    expect(getPaseoBrowserIdForWebContents(secondGuest)).toBe("browser-shared-hosts");
    expect(getPaseoBrowserWorkspaceId("browser-shared-hosts")).toBe("workspace-shared");
    unregisterPaseoBrowser("browser-shared-hosts");
  });

  test("removes registration when the guest is destroyed", () => {
    const profileSession = {};
    const renderer = new FakeRenderer(31);
    const guest = new FakeBrowserGuest(601, renderer, profileSession);
    preparePaseoBrowserWebContents(guest);
    registerAttachedPaseoBrowser({
      browserId: "browser-cleanup",
      workspaceId: "workspace-cleanup",
      webContentsId: guest.id,
      sender: renderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: () => guest,
    });

    expect(getPaseoBrowserIdForWebContents(guest)).toBe("browser-cleanup");

    guest.destroy();

    expect(getPaseoBrowserIdForWebContents(guest)).toBeNull();
  });
});

class FakeNavigatingGuest extends FakeBrowserGuest {
  public url = "about:blank";
  public loading = false;
  public closed = 0;
  private navigate: ((event: unknown, url: string) => void) | null = null;

  public on(event: "did-navigate", listener: (event: unknown, url: string) => void): void {
    expect(event).toBe("did-navigate");
    this.navigate = listener;
  }

  public commit(url: string): void {
    this.url = url;
    this.navigate?.({}, url);
  }

  public isLoadingMainFrame(): boolean {
    return this.loading;
  }

  public getURL(): string {
    return this.url;
  }

  public close(): void {
    this.closed++;
  }
}

describe("retiring a pristine guest for a profile change", () => {
  function registeredGuest(id: number) {
    const profileSession = {};
    const renderer = new FakeRenderer(id + 1000);
    const guest = new FakeNavigatingGuest(id, renderer, profileSession);
    trackBrowserGuestCommits(guest);
    registerAttachedPaseoBrowser({
      browserId: "browser-retire-" + id,
      workspaceId: "workspace-retire",
      webContentsId: guest.id,
      sender: renderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: () => guest,
    });
    return guest;
  }

  test("closes a never-navigated blank guest and unregisters it before it is destroyed", () => {
    const guest = registeredGuest(701);
    expect(retirePristineGuest(guest)).toBe(true);
    expect(guest.closed).toBe(1);
    expect(getPaseoBrowserIdForWebContents(guest)).toBeNull();
  });

  test("keeps in-flight, committed and revisited-blank guests", () => {
    const inFlight = registeredGuest(702);
    inFlight.loading = true;
    const committed = registeredGuest(703);
    committed.commit("https://example.com/");
    const revisited = registeredGuest(704);
    revisited.commit("https://example.com/");
    revisited.commit("about:blank");
    for (const guest of [inFlight, committed, revisited]) {
      expect(retirePristineGuest(guest)).toBe(false);
      expect(guest.closed).toBe(0);
      expect(getPaseoBrowserIdForWebContents(guest)).toBe("browser-retire-" + guest.id);
    }
  });
});
