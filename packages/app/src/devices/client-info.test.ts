import { describe, expect, it } from "vitest";
import { resolveAppClientIdentity } from "./client-info";
import { resolveAppClientIdentity as resolveGpuiClientIdentity } from "./client-info.gpui";
import { resolveNativeClientIdentity } from "./client-info-parsers";

describe("resolveAppClientIdentity (Electron and Web)", () => {
  it("identifies Electron Desktop on macOS, Linux, and Windows with clean deviceName and osVersion", () => {
    expect(
      resolveAppClientIdentity({
        desktop: {
          platform: "darwin",
          deviceName: "MacBook Pro",
          osVersion: "15.3.1",
          browserHostLabel: "MacBook Pro · Window 1 (ABCDEF)",
        },
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "macos",
        name: "MacBook Pro",
        osName: "macOS",
        osVersion: "15.3.1",
      },
    });

    expect(
      resolveAppClientIdentity({
        desktop: {
          platform: "linux",
          deviceName: "workstation",
          osVersion: "Ubuntu 24.04.1 LTS",
        },
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "linux",
        name: "workstation",
        osName: "Linux",
        osVersion: "Ubuntu 24.04.1 LTS",
      },
    });

    expect(
      resolveAppClientIdentity({
        desktop: {
          platform: "win32",
          deviceName: "DEV-PC",
          osVersion: "10.0.22631",
        },
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "windows",
        name: "DEV-PC",
        osName: "Windows",
        osVersion: "10.0.22631",
      },
    });
  });

  it("strips legacy Window N (HEX) suffix if older Electron preload only provides browserHostLabel", () => {
    expect(
      resolveAppClientIdentity({
        desktop: {
          platform: "linux",
          browserHostLabel: "devbox · Window 2 (9F0A1B)",
        },
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "linux",
        name: "devbox",
        osName: "Linux",
      },
    });
  });

  it("identifies web browsers and operating systems from userAgent and userAgentData", () => {
    expect(
      resolveAppClientIdentity({
        desktop: null,
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "web",
        platform: "web",
        browserName: "Chrome",
        osName: "macOS",
        name: "Chrome on macOS",
      },
    });

    expect(
      resolveAppClientIdentity({
        desktop: null,
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "web",
        platform: "web",
        browserName: "Firefox",
        osName: "Windows",
        name: "Firefox on Windows",
      },
    });

    expect(
      resolveAppClientIdentity({
        desktop: null,
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "web",
        platform: "web",
        browserName: "Safari",
        osName: "macOS",
        name: "Safari on macOS",
      },
    });

    expect(
      resolveAppClientIdentity({
        desktop: null,
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
        userAgentData: {
          platform: "Linux",
          brands: [{ brand: "Microsoft Edge", version: "131" }],
        },
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "web",
        platform: "web",
        browserName: "Edge",
        osName: "Linux",
        name: "Edge on Linux",
      },
    });
  });
});

describe("resolveNativeClientIdentity (Android and iOS)", () => {
  it("extracts Android model, manufacturer, and release from RN Platform.constants", () => {
    expect(
      resolveNativeClientIdentity({
        os: "android",
        constants: {
          Manufacturer: "Google",
          Model: "Pixel 9 Pro",
          Release: "15",
        },
        deviceName: undefined,
      }),
    ).toEqual({
      clientType: "mobile",
      clientInfo: {
        appKind: "mobile",
        platform: "android",
        osName: "Android",
        osVersion: "15",
        deviceModel: "Pixel 9 Pro",
        name: "Pixel 9 Pro",
      },
    });

    expect(
      resolveNativeClientIdentity({
        os: "android",
        constants: {
          Manufacturer: "samsung",
          Model: "SM-S928B",
          Release: "14",
        },
        deviceName: "Mo's Galaxy",
      }),
    ).toEqual({
      clientType: "mobile",
      clientInfo: {
        appKind: "mobile",
        platform: "android",
        osName: "Android",
        osVersion: "14",
        deviceModel: "Samsung SM-S928B",
        name: "Mo's Galaxy",
      },
    });
  });

  it("extracts iOS and iPadOS metadata from RN Platform.constants", () => {
    expect(
      resolveNativeClientIdentity({
        os: "ios",
        constants: {
          systemName: "iOS",
          osVersion: "18.3",
          interfaceIdiom: "phone",
        },
        deviceName: "iPhone",
      }),
    ).toEqual({
      clientType: "mobile",
      clientInfo: {
        appKind: "mobile",
        platform: "ios",
        osName: "iOS",
        osVersion: "18.3",
        deviceModel: "iPhone",
        name: "iPhone",
      },
    });

    expect(
      resolveNativeClientIdentity({
        os: "ios",
        constants: {
          systemName: "iPadOS",
          osVersion: "18.3",
          interfaceIdiom: "pad",
        },
        deviceName: undefined,
      }),
    ).toEqual({
      clientType: "mobile",
      clientInfo: {
        appKind: "mobile",
        platform: "ios",
        osName: "iPadOS",
        osVersion: "18.3",
        deviceModel: "iPad",
        name: "iPad",
      },
    });
  });
});

describe("resolveAppClientIdentity (GPUI)", () => {
  it("reports desktop identity with PaseoDesktop hostname on macOS, Linux, and Windows", () => {
    expect(
      resolveGpuiClientIdentity({
        getPlatformOS: () => "macos",
        getPlatformVersion: () => "15.3",
        getPlatformConstants: () => ({ osVersion: "15.3.1", interfaceIdiom: "desktop" }),
        getPaseoDesktopModule: () => ({ hostname: () => "MacBook-Pro" }),
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "macos",
        name: "MacBook-Pro",
        osName: "macOS",
        osVersion: "15.3.1",
      },
    });

    expect(
      resolveGpuiClientIdentity({
        getPlatformOS: () => "linux",
        getPlatformVersion: () => "24.04",
        getPlatformConstants: () => ({ osVersion: "", interfaceIdiom: "desktop" }),
        getPaseoDesktopModule: () => ({ hostname: () => "devbox" }),
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "linux",
        name: "devbox",
        osName: "Linux",
        osVersion: "24.04",
      },
    });

    expect(
      resolveGpuiClientIdentity({
        getPlatformOS: () => "windows",
        getPlatformVersion: () => "10.0.26100",
        getPlatformConstants: () => ({ osVersion: "10.0.26100", interfaceIdiom: "desktop" }),
        getPaseoDesktopModule: () => ({ hostname: () => "WIN-DEV" }),
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "windows",
        name: "WIN-DEV",
        osName: "Windows",
        osVersion: "10.0.26100",
      },
    });
  });

  it("omits name when PaseoDesktop hostname is unavailable or blank", () => {
    expect(
      resolveGpuiClientIdentity({
        getPlatformOS: () => "macos",
        getPlatformVersion: () => "15.3",
        getPlatformConstants: () => undefined,
        getPaseoDesktopModule: () => ({ hostname: () => "   " }),
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "macos",
        osName: "macOS",
        osVersion: "15.3",
      },
    });

    expect(
      resolveGpuiClientIdentity({
        getPlatformOS: () => "linux",
        getPlatformVersion: () => undefined,
        getPlatformConstants: () => undefined,
        getPaseoDesktopModule: () => null,
      }),
    ).toEqual({
      clientType: "browser",
      clientInfo: {
        appKind: "desktop",
        platform: "linux",
        osName: "Linux",
      },
    });
  });
});
