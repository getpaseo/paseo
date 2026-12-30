import { beforeEach, describe, expect, it, vi } from "vitest";

const { isElectronRuntimeMock, shouldRouteMock, openExternalUrlMock } = vi.hoisted(() => ({
  isElectronRuntimeMock: vi.fn(() => true),
  shouldRouteMock: vi.fn(({ url }: { url: string }) => url === "http://localhost:3000"),
  openExternalUrlMock: vi.fn(async (_url: string) => {}),
}));

vi.mock("@/desktop/host", () => ({
  getDesktopHost: () => null,
  isElectronRuntime: isElectronRuntimeMock,
}));
vi.mock("@/desktop/browser/proxy", () => ({
  shouldRouteWorkspaceUrlToProxiedBrowser: shouldRouteMock,
}));
vi.mock("@/hooks/use-settings", () => ({
  loadAppSettingsFromStorage: async () => ({ serviceUrlBehavior: "external" }),
  persistAppSettings: vi.fn(),
}));
vi.mock("@/i18n/i18next", () => ({ i18n: { t: (key: string) => key } }));
vi.mock("@/utils/open-external-url", () => ({ openExternalUrl: openExternalUrlMock }));

import { openServiceUrl } from "./open-service-url";

const daemonUrl = "http://100.100.1.5:3000";
const proxiedUrl = "http://localhost:3000";

beforeEach(() => {
  vi.clearAllMocks();
  isElectronRuntimeMock.mockReturnValue(true);
  shouldRouteMock.mockImplementation(({ url }) => url === proxiedUrl);
});

describe("openServiceUrl for a learned direct route", () => {
  it("opens the host-local URL through Electron's browser proxy", async () => {
    const openInApp = vi.fn();

    await openServiceUrl(daemonUrl, { openInApp, serverId: "srv_test", proxiedUrl });

    expect(shouldRouteMock).toHaveBeenCalledWith({ serverId: "srv_test", url: proxiedUrl });
    expect(openInApp).toHaveBeenCalledWith(proxiedUrl);
    expect(openExternalUrlMock).not.toHaveBeenCalled();
  });

  it("opens the daemon address externally on mobile and browser clients", async () => {
    isElectronRuntimeMock.mockReturnValue(false);
    const openInApp = vi.fn();

    await openServiceUrl(daemonUrl, { openInApp, serverId: "srv_test", proxiedUrl });

    expect(openInApp).not.toHaveBeenCalled();
    expect(openExternalUrlMock).toHaveBeenCalledWith(daemonUrl);
  });

  it("opens the daemon address externally when the host proxy is unavailable", async () => {
    shouldRouteMock.mockReturnValue(false);
    const openInApp = vi.fn();

    await openServiceUrl(daemonUrl, { openInApp, serverId: "srv_test", proxiedUrl });

    expect(openInApp).not.toHaveBeenCalled();
    expect(openExternalUrlMock).toHaveBeenCalledWith(daemonUrl);
  });
});
