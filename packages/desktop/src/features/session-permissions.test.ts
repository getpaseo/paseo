import { describe, expect, it, vi } from "vitest";
import { clearPaseoBrowserProfile } from "./browser-profile.js";
import {
  installAppSessionPermissions,
  installBrowserWebviewSessionPermissions,
  resolveAppTrustedOrigin,
  type PermissionSessionLike,
} from "./session-permissions.js";

function createFakeSession() {
  let checkHandler: Parameters<PermissionSessionLike["setPermissionCheckHandler"]>[0] = null;
  let requestHandler: Parameters<PermissionSessionLike["setPermissionRequestHandler"]>[0] = null;
  let deviceHandler: Parameters<PermissionSessionLike["setDevicePermissionHandler"]>[0] = null;
  let usbProtectedClassesHandler:
    | Parameters<NonNullable<PermissionSessionLike["setUSBProtectedClassesHandler"]>>[0]
    | null = null;
  let bluetoothPairingHandler:
    | Parameters<NonNullable<PermissionSessionLike["setBluetoothPairingHandler"]>>[0]
    | null = null;

  const session: PermissionSessionLike = {
    setPermissionCheckHandler: vi.fn((handler) => {
      checkHandler = handler;
    }),
    setPermissionRequestHandler: vi.fn((handler) => {
      requestHandler = handler;
    }),
    setDevicePermissionHandler: vi.fn((handler) => {
      deviceHandler = handler;
    }),
    setUSBProtectedClassesHandler: vi.fn((handler) => {
      usbProtectedClassesHandler = handler;
    }),
    setBluetoothPairingHandler: vi.fn((handler) => {
      bluetoothPairingHandler = handler;
    }),
  };

  function check(
    webContents: { getType: () => string } | null,
    permission: string,
    requestingOrigin: string,
    details: {
      isMainFrame: boolean;
      requestingUrl?: string;
      securityOrigin?: string;
      embeddingOrigin?: string;
      mediaType?: "video" | "audio" | "unknown";
    } = { isMainFrame: true },
  ): boolean {
    if (!checkHandler) {
      throw new Error("Permission check handler was not installed");
    }
    return checkHandler(webContents as never, permission as never, requestingOrigin, details);
  }

  function requestAsync(
    webContents: { getType: () => string },
    permission: string,
    details: {
      isMainFrame: boolean;
      requestingUrl: string;
      securityOrigin?: string;
      mediaTypes?: Array<"video" | "audio">;
      externalURL?: string;
    } = { isMainFrame: true, requestingUrl: "https://example.com/" },
  ): Promise<boolean> {
    if (!requestHandler) {
      throw new Error("Permission request handler was not installed");
    }
    return new Promise<boolean>((resolve) => {
      requestHandler!(
        webContents as never,
        permission as never,
        (value) => {
          resolve(value);
        },
        details as never,
      );
    });
  }

  function request(
    webContents: { getType: () => string },
    permission: string,
    details: {
      isMainFrame: boolean;
      requestingUrl: string;
      securityOrigin?: string;
      mediaTypes?: Array<"video" | "audio">;
      externalURL?: string;
    } = { isMainFrame: true, requestingUrl: "https://example.com/" },
  ): boolean {
    if (!requestHandler) {
      throw new Error("Permission request handler was not installed");
    }
    let granted: boolean | undefined;
    requestHandler(
      webContents as never,
      permission as never,
      (value) => {
        granted = value;
      },
      details as never,
    );
    if (granted === undefined) {
      throw new Error("Permission request handler did not invoke callback synchronously");
    }
    return granted;
  }

  function checkDevice(details: {
    deviceType: "hid" | "serial" | "usb";
    origin: string;
    device?: object;
  }): boolean {
    if (!deviceHandler) {
      throw new Error("Device permission handler was not installed");
    }
    return deviceHandler({ device: {}, ...details } as never);
  }

  return {
    session,
    check,
    request,
    requestAsync,
    checkDevice,
    getUsbProtectedClasses: (protectedClasses: string[]) => {
      if (!usbProtectedClassesHandler) {
        throw new Error("USB protected classes handler was not installed");
      }
      return usbProtectedClassesHandler({ protectedClasses: protectedClasses as never });
    },
    pairBluetooth: () => {
      if (!bluetoothPairingHandler) {
        throw new Error("Bluetooth pairing handler was not installed");
      }
      let response: { confirmed: boolean } | undefined;
      bluetoothPairingHandler({ deviceId: "dev-1", pairingKind: "confirm", frame: null }, (res) => {
        response = res;
      });
      return response;
    },
  };
}

describe("browser webview session permissions", () => {
  const deniedPermissions = [
    "media",
    "display-capture",
    "geolocation",
    "geolocation-approximate",
    "notifications",
    "clipboard-read",
    "deprecated-sync-clipboard-read",
    "midi",
    "midiSysex",
    "usb",
    "hid",
    "serial",
    "bluetooth",
    "pointerLock",
    "keyboardLock",
    "openExternal",
    "fileSystem",
    "local-network",
    "local-network-access",
    "loopback-network",
    "local-fonts",
    "idle-detection",
    "sensors",
    "nfc",
    "ar",
    "vr",
    "hand-tracking",
    "screen-wake-lock",
    "system-wake-lock",
    "window-management",
    "speaker-selection",
    "storage-access",
    "top-level-storage-access",
    "mediaKeySystem",
    "payment-handler",
    "web-printing",
    "web-app-installation",
    "captured-surface-control",
    "automatic-fullscreen",
    "background-fetch",
    "background-sync",
    "periodic-background-sync",
    "persistent-storage",
    "smart-card",
    "unknown",
  ];

  const allowedHarmlessPermissions = ["fullscreen", "clipboard-sanitized-write"];

  it("denies sensitive permissions by default for both checks and requests", () => {
    const fake = createFakeSession();
    const guest = { getType: () => "webview" };

    installBrowserWebviewSessionPermissions(fake.session);

    for (const permission of deniedPermissions) {
      expect(fake.check(guest, permission, "https://example.com/")).toBe(false);
      expect(
        fake.request(guest, permission, {
          isMainFrame: true,
          requestingUrl: "https://example.com/",
          mediaTypes: permission === "media" ? ["audio", "video"] : undefined,
        }),
      ).toBe(false);
    }
  });

  it("explicitly allows only harmless non-sensitive UX permissions", () => {
    const fake = createFakeSession();
    const guest = { getType: () => "webview" };

    installBrowserWebviewSessionPermissions(fake.session);

    for (const permission of allowedHarmlessPermissions) {
      expect(fake.check(guest, permission, "https://example.com/")).toBe(true);
      expect(
        fake.request(guest, permission, {
          isMainFrame: true,
          requestingUrl: "https://example.com/",
        }),
      ).toBe(true);
    }
  });

  it.each([false, true])(
    "asks for consent on a query-first flow and returns the %s decision",
    (allowed) => {
      const fake = createFakeSession();
      const requestLoopbackAccess = vi.fn(() => allowed);
      const guest = {
        getType: () => "webview",
        getURL: () => "https://login.example.com/signin",
        isDestroyed: () => false,
      };

      installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

      expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(allowed);
      expect(requestLoopbackAccess).toHaveBeenCalledExactlyOnceWith(
        guest,
        "https://login.example.com",
      );
      expect(
        fake.request(guest, "loopback-network", {
          isMainFrame: true,
          requestingUrl: guest.getURL(),
        }),
      ).toBe(allowed);
      expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(allowed);
      expect(requestLoopbackAccess).toHaveBeenCalledTimes(1);
    },
  );

  it("prompts on a request-first flow and shares the decision with tabs and popups in its session", () => {
    const fake = createFakeSession();
    const requestLoopbackAccess = vi.fn(() => true);
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/signin",
      isDestroyed: () => false,
    };
    const details = { isMainFrame: true, requestingUrl: guest.getURL() };

    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

    expect(fake.request(guest, "loopback-network", details)).toBe(true);
    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(true);
    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

    const popup = {
      ...guest,
      getType: () => "window",
      getURL: () => "https://login.example.com/popup",
    };
    expect(fake.check(popup, "loopback-network", popup.getURL())).toBe(true);
    expect(
      fake.request(popup, "loopback-network", {
        isMainFrame: true,
        requestingUrl: popup.getURL(),
      }),
    ).toBe(true);
    expect(requestLoopbackAccess).toHaveBeenCalledExactlyOnceWith(
      guest,
      "https://login.example.com",
    );

    const otherSession = createFakeSession();
    const denyOtherProfile = vi.fn(() => false);
    installBrowserWebviewSessionPermissions(otherSession.session, {
      requestLoopbackAccess: denyOtherProfile,
    });
    expect(otherSession.check(guest, "loopback-network", guest.getURL())).toBe(false);
    expect(denyOtherProfile).toHaveBeenCalledTimes(1);
    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(true);
  });

  it("keeps approvals separate between sites and ports in the same profile", () => {
    const fake = createFakeSession();
    const requestLoopbackAccess = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/",
      isDestroyed: () => false,
    };

    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });
    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(true);

    for (const origin of ["https://other.example.com", "https://login.example.com:8443"]) {
      const otherGuest = { ...guest, getURL: () => origin };
      expect(fake.check(otherGuest, "loopback-network", origin)).toBe(false);
      expect(
        fake.request(otherGuest, "loopback-network", {
          isMainFrame: true,
          requestingUrl: origin,
        }),
      ).toBe(false);
    }

    expect(requestLoopbackAccess.mock.calls.map(([, origin]) => origin)).toEqual([
      "https://login.example.com",
      "https://other.example.com",
      "https://login.example.com:8443",
    ]);
    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(true);
  });

  it("denies other sensitive permissions when loopback prompts are enabled", () => {
    const fake = createFakeSession();
    const requestLoopbackAccess = vi.fn(() => true);
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/",
      isDestroyed: () => false,
    };

    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

    for (const permission of deniedPermissions.filter(
      (candidate) => candidate !== "loopback-network",
    )) {
      expect(fake.check(guest, permission, guest.getURL())).toBe(false);
      expect(
        fake.request(guest, permission, {
          isMainFrame: true,
          requestingUrl: guest.getURL(),
        }),
      ).toBe(false);
    }

    expect(requestLoopbackAccess).not.toHaveBeenCalled();
  });

  it("denies reentrant checks and requests until the open dialog is answered", () => {
    const fake = createFakeSession();
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/",
      isDestroyed: () => false,
    };
    const details = { isMainFrame: true, requestingUrl: guest.getURL() };
    const requestLoopbackAccess = vi.fn(() => {
      expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(false);
      expect(fake.request(guest, "loopback-network", details)).toBe(false);
      return true;
    });

    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(true);
    expect(fake.request(guest, "loopback-network", details)).toBe(true);
    expect(requestLoopbackAccess).toHaveBeenCalledTimes(1);
  });

  it("rejects insecure origins, subframes, closed tabs, and origins different from the requesting tab", () => {
    const fake = createFakeSession();
    const requestLoopbackAccess = vi.fn(() => true);
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/",
      isDestroyed: () => false,
    };

    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

    for (const requestingUrl of [
      "http://login.example.com/",
      "https://other.example.com/",
      "null",
    ]) {
      expect(fake.check(guest, "loopback-network", requestingUrl)).toBe(false);
      expect(fake.request(guest, "loopback-network", { isMainFrame: true, requestingUrl })).toBe(
        false,
      );
    }

    expect(fake.check(guest, "loopback-network", guest.getURL(), { isMainFrame: false })).toBe(
      false,
    );
    expect(
      fake.request(guest, "loopback-network", {
        isMainFrame: false,
        requestingUrl: guest.getURL(),
      }),
    ).toBe(false);
    expect(fake.check(null, "loopback-network", guest.getURL())).toBe(false);

    const closedGuest = { ...guest, isDestroyed: () => true };
    expect(fake.check(closedGuest, "loopback-network", guest.getURL())).toBe(false);
    expect(
      fake.request(closedGuest, "loopback-network", {
        isMainFrame: true,
        requestingUrl: guest.getURL(),
      }),
    ).toBe(false);
    expect(requestLoopbackAccess).not.toHaveBeenCalled();
  });

  it.each(["navigation", "closed tab"])(
    "discards approval after %s while the prompt is open",
    (change) => {
      const fake = createFakeSession();
      let currentUrl = "https://login.example.com/";
      let destroyed = false;
      const guest = {
        getType: () => "webview",
        getURL: () => currentUrl,
        isDestroyed: () => destroyed,
      };
      const details = { isMainFrame: true, requestingUrl: currentUrl };
      const requestLoopbackAccess = vi
        .fn()
        .mockImplementationOnce(() => {
          currentUrl = change === "navigation" ? "https://other.example.com/" : currentUrl;
          destroyed = change === "closed tab";
          return true;
        })
        .mockReturnValue(false);

      installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

      expect(fake.request(guest, "loopback-network", details)).toBe(false);
      currentUrl = details.requestingUrl;
      destroyed = false;
      expect(fake.check(guest, "loopback-network", currentUrl)).toBe(false);
      expect(requestLoopbackAccess).toHaveBeenCalledTimes(2);
    },
  );

  it("denies a dialog failure without caching it and lets the site retry", () => {
    const fake = createFakeSession();
    const requestLoopbackAccess = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("window closed");
      })
      .mockReturnValueOnce(true);
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/",
      isDestroyed: () => false,
    };
    const details = { isMainFrame: true, requestingUrl: guest.getURL() };

    installBrowserWebviewSessionPermissions(fake.session, { requestLoopbackAccess });

    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(false);
    expect(fake.request(guest, "loopback-network", details)).toBe(true);
    expect(requestLoopbackAccess).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "clears the saved %s decision before reloading the browser profile",
    async (allowed) => {
      const fake = createFakeSession();
      const profileSession = Object.assign(fake.session, {
        clearStorageData: async () => {},
        clearCache: async () => {},
        clearAuthCache: async () => {},
      });
      const guest = {
        id: 1,
        getType: () => "webview",
        getURL: () => "https://login.example.com/",
        isDestroyed: () => false,
        reload() {
          expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(!allowed);
        },
      };
      const requestLoopbackAccess = vi.fn().mockReturnValueOnce(allowed).mockReturnValue(!allowed);

      installBrowserWebviewSessionPermissions(profileSession, { requestLoopbackAccess });
      expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(allowed);

      await clearPaseoBrowserProfile({
        profileSessions: [profileSession],
        listGuests: () => [guest],
        logReloadError: (id, error) => {
          throw new Error(`Failed to reload ${id}`, { cause: error });
        },
      });

      expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(!allowed);
      expect(requestLoopbackAccess).toHaveBeenCalledTimes(2);
    },
  );

  it("discards an open dialog's approval when the browser profile is cleared", async () => {
    const fake = createFakeSession();
    const profileSession = Object.assign(fake.session, {
      clearStorageData: async () => {},
      clearCache: async () => {},
      clearAuthCache: async () => {},
    });
    const guest = {
      getType: () => "webview",
      getURL: () => "https://login.example.com/",
      isDestroyed: () => false,
    };
    let clearing = Promise.resolve();
    const requestLoopbackAccess = vi
      .fn()
      .mockImplementationOnce(() => {
        clearing = clearPaseoBrowserProfile({
          profileSessions: [profileSession],
          listGuests: () => [],
          logReloadError: vi.fn(),
        });
        return true;
      })
      .mockReturnValue(false);

    installBrowserWebviewSessionPermissions(profileSession, { requestLoopbackAccess });

    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(false);
    await clearing;
    expect(fake.check(guest, "loopback-network", guest.getURL())).toBe(false);
    expect(requestLoopbackAccess).toHaveBeenCalledTimes(2);
  });

  it("denies all device permissions, keeps USB classes protected, and cancels Bluetooth pairing", () => {
    const fake = createFakeSession();

    installBrowserWebviewSessionPermissions(fake.session);

    expect(fake.checkDevice({ deviceType: "usb", origin: "https://example.com/" })).toBe(false);
    expect(fake.checkDevice({ deviceType: "hid", origin: "https://example.com/" })).toBe(false);
    expect(fake.checkDevice({ deviceType: "serial", origin: "https://example.com/" })).toBe(false);
    expect(fake.getUsbProtectedClasses(["hid", "mass-storage", "video"])).toEqual([
      "hid",
      "mass-storage",
      "video",
    ]);
    expect(fake.pairBluetooth()).toEqual({ confirmed: false });
  });

  it("is idempotent when called multiple times on the same session", () => {
    const fake = createFakeSession();

    installBrowserWebviewSessionPermissions(fake.session);
    installBrowserWebviewSessionPermissions(fake.session);

    expect(fake.session.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(fake.session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(fake.session.setDevicePermissionHandler).toHaveBeenCalledTimes(1);
    expect(fake.session.setUSBProtectedClassesHandler).toHaveBeenCalledTimes(1);
    expect(fake.session.setBluetoothPairingHandler).toHaveBeenCalledTimes(1);
  });
});

describe("main app session permissions", () => {
  it("resolves trusted app origin for packaged and dev URLs and fails closed on invalid input", () => {
    expect(
      resolveAppTrustedOrigin({
        isPackaged: true,
        appScheme: "paseo",
        devServerUrl: "http://localhost:8081",
      }),
    ).toBe("paseo://app");

    expect(
      resolveAppTrustedOrigin({
        isPackaged: false,
        appScheme: "paseo",
        devServerUrl: "http://localhost:8081/chat",
      }),
    ).toBe("http://localhost:8081");

    expect(
      resolveAppTrustedOrigin({
        isPackaged: false,
        appScheme: "paseo",
        devServerUrl: "not-a-valid-url",
      }),
    ).toBeNull();
  });

  it("preserves microphone audio, notifications, clipboard, and fullscreen on the trusted main frame", () => {
    const fake = createFakeSession();
    const appWindow = { getType: () => "window" };

    installAppSessionPermissions(fake.session, { trustedOrigin: "paseo://app" });

    // Electron passes requestingOrigin with a trailing slash (e.g. "paseo://app/").
    expect(
      fake.check(appWindow, "media", "paseo://app/", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
        mediaType: "audio",
      }),
    ).toBe(true);
    expect(
      fake.request(appWindow, "media", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
        securityOrigin: "paseo://app/",
        mediaTypes: ["audio"],
      }),
    ).toBe(true);

    for (const permission of [
      "notifications",
      "clipboard-read",
      "clipboard-sanitized-write",
      "fullscreen",
    ]) {
      expect(
        fake.check(appWindow, permission, "paseo://app/", {
          isMainFrame: true,
          requestingUrl: "paseo://app/chat",
        }),
      ).toBe(true);
      expect(
        fake.request(appWindow, permission, {
          isMainFrame: true,
          requestingUrl: "paseo://app/chat",
          securityOrigin: "paseo://app/",
        }),
      ).toBe(true);
    }
  });

  it("denies video camera, geolocation, devices, subframes, and untrusted origins in the app session", () => {
    const fake = createFakeSession();
    const appWindow = { getType: () => "window" };
    const guest = { getType: () => "webview" };

    installAppSessionPermissions(fake.session, { trustedOrigin: "http://localhost:8081" });

    // Video camera is denied even for the trusted main frame
    expect(
      fake.check(appWindow, "media", "http://localhost:8081/", {
        isMainFrame: true,
        requestingUrl: "http://localhost:8081/",
        mediaType: "video",
      }),
    ).toBe(false);
    expect(
      fake.request(appWindow, "media", {
        isMainFrame: true,
        requestingUrl: "http://localhost:8081/",
        securityOrigin: "http://localhost:8081/",
        mediaTypes: ["video"],
      }),
    ).toBe(false);
    expect(
      fake.request(appWindow, "media", {
        isMainFrame: true,
        requestingUrl: "http://localhost:8081/",
        securityOrigin: "http://localhost:8081/",
        mediaTypes: ["audio", "video"],
      }),
    ).toBe(false);
    expect(
      fake.request(appWindow, "media", {
        isMainFrame: true,
        requestingUrl: "http://localhost:8081/",
        securityOrigin: "http://localhost:8081/",
        mediaTypes: [],
      }),
    ).toBe(false);

    // Other sensitive permissions are denied even on the trusted main frame
    for (const permission of [
      "geolocation",
      "usb",
      "hid",
      "serial",
      "midi",
      "display-capture",
      "pointerLock",
      "openExternal",
    ]) {
      expect(
        fake.check(appWindow, permission, "http://localhost:8081/", {
          isMainFrame: true,
          requestingUrl: "http://localhost:8081/",
        }),
      ).toBe(false);
      expect(
        fake.request(appWindow, permission, {
          isMainFrame: true,
          requestingUrl: "http://localhost:8081/",
          securityOrigin: "http://localhost:8081/",
        }),
      ).toBe(false);
    }

    // Subframes (e.g. sandboxed HTML previews or Mermaid iframes) are denied
    expect(
      fake.check(appWindow, "media", "http://localhost:8081/", {
        isMainFrame: false,
        requestingUrl: "data:text/html,hi",
        embeddingOrigin: "http://localhost:8081/",
        mediaType: "audio",
      }),
    ).toBe(false);
    expect(
      fake.check(appWindow, "notifications", "", {
        isMainFrame: false,
        requestingUrl: "data:text/html,hi",
        embeddingOrigin: "http://localhost:8081/",
      }),
    ).toBe(false);
    expect(
      fake.request(appWindow, "clipboard-read", {
        isMainFrame: false,
        requestingUrl: "http://localhost:8081/",
        securityOrigin: "http://localhost:8081/",
      }),
    ).toBe(false);

    // Untrusted origins, null webContents, and webview webContents are denied
    expect(
      fake.check(appWindow, "media", "https://evil.example/", {
        isMainFrame: true,
        requestingUrl: "https://evil.example/",
        mediaType: "audio",
      }),
    ).toBe(false);
    expect(
      fake.check(null, "notifications", "http://localhost:8081/", {
        isMainFrame: true,
        requestingUrl: "http://localhost:8081/",
      }),
    ).toBe(false);
    expect(
      fake.check(guest, "media", "http://localhost:8081/", {
        isMainFrame: true,
        requestingUrl: "http://localhost:8081/",
        mediaType: "audio",
      }),
    ).toBe(false);

    // Device permissions are denied
    expect(fake.checkDevice({ deviceType: "usb", origin: "http://localhost:8081/" })).toBe(false);
    expect(fake.checkDevice({ deviceType: "hid", origin: "http://localhost:8081/" })).toBe(false);
    expect(fake.checkDevice({ deviceType: "serial", origin: "http://localhost:8081/" })).toBe(
      false,
    );
  });

  it("is idempotent when installed twice on the app session", () => {
    const fake = createFakeSession();

    installAppSessionPermissions(fake.session, { trustedOrigin: "paseo://app" });
    installAppSessionPermissions(fake.session, { trustedOrigin: "paseo://app" });

    expect(fake.session.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(fake.session.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(fake.session.setDevicePermissionHandler).toHaveBeenCalledTimes(1);
  });

  it("delegates trusted main-frame openExternal requests to externalProtocolPolicy and keeps subframes/webviews denied", async () => {
    const fake = createFakeSession();
    const appWindow = { getType: () => "window" };
    const guest = { getType: () => "webview" };
    const authorize = vi.fn(async (url: string) => url.startsWith("vscode://"));
    const resolveParentWindow = vi.fn(() => ({ id: "main-win" }) as never);

    installAppSessionPermissions(fake.session, {
      trustedOrigin: "paseo://app",
      externalProtocolPolicy: { authorize },
      resolveParentWindow,
    });

    // Permission check handler stays false so openExternal always goes through the async policy.
    expect(
      fake.check(appWindow, "openExternal", "paseo://app/", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
      }),
    ).toBe(false);

    // Trusted main frame delegates to the single externalProtocolPolicy owner.
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
        externalURL: "vscode://vscode-remote/ssh-remote+box/repo",
      }),
    ).toBe(true);
    expect(authorize).toHaveBeenCalledWith("vscode://vscode-remote/ssh-remote+box/repo", {
      parentWindow: { id: "main-win" },
    });

    // Denied URLs return false from the policy.
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
        externalURL: "file:///etc/passwd",
      }),
    ).toBe(false);

    // Missing externalURL fails closed without calling policy.
    authorize.mockClear();
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
      }),
    ).toBe(false);
    expect(authorize).not.toHaveBeenCalled();

    // Sandboxed subframes (FileHtmlPreview, DocumentFrame, MermaidFence) are denied before policy.
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: false,
        requestingUrl: "data:text/html,<h1>preview</h1>",
        externalURL: "vscode://file/tmp/a.ts",
      }),
    ).toBe(false);
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: false,
        requestingUrl: "paseo://app/chat",
        externalURL: "vscode://file/tmp/a.ts",
      }),
    ).toBe(false);

    // Embedded browser webviews and untrusted origins are denied before policy.
    expect(
      await fake.requestAsync(guest, "openExternal", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
        externalURL: "vscode://file/tmp/a.ts",
      }),
    ).toBe(false);
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: true,
        requestingUrl: "https://evil.example/",
        externalURL: "vscode://file/tmp/a.ts",
      }),
    ).toBe(false);
    expect(authorize).not.toHaveBeenCalled();

    // Policy rejection fails closed instead of hanging the callback.
    authorize.mockRejectedValueOnce(new Error("boom"));
    expect(
      await fake.requestAsync(appWindow, "openExternal", {
        isMainFrame: true,
        requestingUrl: "paseo://app/chat",
        externalURL: "vscode://file/tmp/a.ts",
      }),
    ).toBe(false);
  });
});
