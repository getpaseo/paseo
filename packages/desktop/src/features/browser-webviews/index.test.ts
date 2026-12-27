import { describe, expect, test } from "vitest";
import { getBrowserPartition, PASEO_BROWSER_PROFILE_PARTITION } from "../browser-partition.js";
import {
  buildPaseoBrowserWebviewPreferences,
  getPaseoBrowserIdForWebContents,
  getPaseoBrowserScope,
  isPaseoBrowserWebviewAttach,
  preparePaseoBrowserWebContents,
  registerAttachedPaseoBrowser,
  unregisterPaseoBrowser,
  unregisterPaseoBrowserFromHost,
} from "./index.js";

function hostPartitionFor(serverId: string, profileSlug = "default"): string {
  return getBrowserPartition({ kind: "host", serverId }, profileSlug);
}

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
    const hostPartition = hostPartitionFor("remote-host-a");
    const unregisteredHostPartition = hostPartitionFor("remote-host-b");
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
    const hostPartition = hostPartitionFor("remote-host-a");
    const proxiedSession = {};
    const renderer = new FakeRenderer(9);
    const guest = new FakeBrowserGuest(901, renderer, proxiedSession);

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-proxied",
      serverId: "remote-host-a",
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
    expect(getPaseoBrowserScope("browser-proxied")).toEqual({
      serverId: "remote-host-a",
      workspaceId: "workspace-remote",
    });
    unregisterPaseoBrowser("browser-proxied");
  });

  test("rejects a host partition belonging to another serverId", () => {
    const otherHostPartition = hostPartitionFor("remote-host-b");
    const proxiedSession = {};
    const renderer = new FakeRenderer(91);
    const guest = new FakeBrowserGuest(911, renderer, proxiedSession);

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-mismatched-host",
      serverId: "remote-host-a",
      workspaceId: "workspace-remote",
      webContentsId: guest.id,
      sender: renderer,
      partition: otherHostPartition,
      sessionFromPartition: (partition) => (partition === otherHostPartition ? proxiedSession : {}),
      isAllowedHostSession: (session) => session === proxiedSession,
      findWebContents: () => guest,
    });

    expect(registered).toBe(false);
    expect(getPaseoBrowserIdForWebContents(guest)).toBeNull();
  });

  test("admits a host-proxied named profile only once its session is bound to the host proxy", () => {
    const boundWork = hostPartitionFor("remote-host-a", "work");
    const unboundWork = hostPartitionFor("remote-host-b", "work");
    const isAllowedHostPartition = (partition: string) => partition === boundWork;

    expect(
      isPaseoBrowserWebviewAttach({
        src: "http://localhost:3000",
        partition: boundWork,
        isAllowedHostPartition,
      }),
    ).toBe(true);
    expect(
      isPaseoBrowserWebviewAttach({
        src: "http://localhost:3000",
        partition: unboundWork,
        isAllowedHostPartition,
      }),
    ).toBe(false);
    expect(
      isPaseoBrowserWebviewAttach({ src: "http://localhost:3000", partition: boundWork }),
    ).toBe(false);
  });

  test("registers a guest on a host-proxied named profile only when its session is proxied", () => {
    const workPartition = hostPartitionFor("remote-host-a", "work");
    const proxiedSession = {};
    const renderer = new FakeRenderer(10);
    const guest = new FakeBrowserGuest(1001, renderer, proxiedSession);
    const register = (isAllowedHostSession: (session: object) => boolean) =>
      registerAttachedPaseoBrowser({
        browserId: "browser-proxied-work",
        serverId: "remote-host-a",
        workspaceId: "workspace-remote",
        webContentsId: guest.id,
        sender: renderer,
        partition: workPartition,
        sessionFromPartition: (partition) => (partition === workPartition ? proxiedSession : {}),
        isAllowedHostSession,
        findWebContents: () => guest,
      });

    expect(register(() => false)).toBe(false);
    expect(register((session) => session === proxiedSession)).toBe(true);
    expect(getPaseoBrowserIdForWebContents(guest)).toBe("browser-proxied-work");
    unregisterPaseoBrowser("browser-proxied-work");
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
      serverId: "local-host",
      workspaceId: "workspace-a",
      webContentsId: guest.id,
      sender: renderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: () => guest,
    });

    expect(registered).toBe(true);
    expect(getPaseoBrowserIdForWebContents(guest)).toBe("browser-a");
    expect(getPaseoBrowserScope("browser-a")).toEqual({
      serverId: "local-host",
      workspaceId: "workspace-a",
    });
    unregisterPaseoBrowser("browser-a");
  });

  test("rejects a guest hosted by another renderer", () => {
    const profileSession = {};
    const owner = new FakeRenderer(1);
    const claimant = new FakeRenderer(2);
    const guest = new FakeBrowserGuest(201, owner, profileSession);

    const registered = registerAttachedPaseoBrowser({
      browserId: "browser-rejected-owner",
      serverId: "local-host",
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
      serverId: "local-host",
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
      serverId: "local-host",
      workspaceId: "workspace-second",
      webContentsId: secondGuest.id,
      sender: secondRenderer,
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      sessionFromPartition: () => profileSession,
      findWebContents: (id) => guests.get(id) ?? null,
    });
    registerAttachedPaseoBrowser({
      browserId: "browser-first",
      serverId: "local-host",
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
        serverId: "local-host",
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
    expect(getPaseoBrowserScope("browser-shared-hosts")).toEqual({
      serverId: "local-host",
      workspaceId: "workspace-shared",
    });
    unregisterPaseoBrowser("browser-shared-hosts");
  });

  test("removes registration when the guest is destroyed", () => {
    const profileSession = {};
    const renderer = new FakeRenderer(31);
    const guest = new FakeBrowserGuest(601, renderer, profileSession);
    preparePaseoBrowserWebContents(guest);
    registerAttachedPaseoBrowser({
      browserId: "browser-cleanup",
      serverId: "local-host",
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

describe("buildPaseoBrowserWebviewPreferences", () => {
  test("hardens every browser webview guest and keeps the guest canvas opaque", () => {
    const preferences = buildPaseoBrowserWebviewPreferences({});

    expect(preferences.nodeIntegration).toBe(false);
    expect(preferences.nodeIntegrationInSubFrames).toBe(true);
    expect(preferences.nodeIntegrationInWorker).toBe(false);
    expect(preferences.contextIsolation).toBe(true);
    expect(preferences.sandbox).toBe(true);
    expect(preferences.webSecurity).toBe(true);
    expect(preferences.webviewTag).toBe(false);
    expect(preferences.allowRunningInsecureContent).toBe(false);
    // Single-line mutation guard: deleting `transparent: false` from
    // buildPaseoBrowserWebviewPreferences makes this assertion fail
    // (expected false, received undefined), which is the coverage main.ts's
    // will-attach-webview hook cannot get any other way.
    expect(preferences.transparent).toBe(false);
  });

  test("overrides unsafe values supplied by the caller", () => {
    const preferences = buildPaseoBrowserWebviewPreferences({
      nodeIntegration: true,
      sandbox: false,
      transparent: true,
    });

    expect(preferences.nodeIntegration).toBe(false);
    expect(preferences.sandbox).toBe(true);
    expect(preferences.transparent).toBe(false);
  });
});
