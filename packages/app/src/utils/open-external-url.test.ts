import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { describe, expect, it, vi } from "vitest";
import { createLinkOpener, openExternalUrl } from "./open-external-url";

const workspaceLink = "paseo://h/srv_1/open-workspace?path=%2Frepo";

describe("unified link opening", () => {
  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ms-msdt:/id%20PCWDiagnostic",
    "intent://scan",
    "content://com.android.contacts/1",
    "paseo://pair#offer=secret",
    "paseo://app/chat",
    "paseo://unknown",
    "/relative",
    "invalid",
  ])("safely ignores blocked or invalid URL %s for fire-and-forget callers", async (url) => {
    await expect(openExternalUrl(url)).resolves.toBeUndefined();
  });

  it("routes web, custom app, and internal paseo:// links consistently on Desktop", async () => {
    const desktopOpened: string[] = [];
    const internalOpened: PaseoInternalLinkTarget[] = [];
    const browserOpened: string[] = [];

    const open = createLinkOpener({
      isWeb: true,
      getDesktopOpenUrl: () => async (url) => {
        desktopOpened.push(url);
      },
      openBrowserWindow: (url) => browserOpened.push(url),
      openNativeUrl: vi.fn(),
      authorizeMobileExternalProtocol: vi.fn(async () => false),
      openInternalLink: (target) => internalOpened.push(target),
    });

    await open("https://paseo.sh/docs");
    await open("vscode://vscode-remote/ssh-remote+box/repo");
    await open("paseo://h/srv-1/agent/agent-2");
    await open(workspaceLink);
    await open("paseo://pair#offer=secret");
    await open("javascript:alert(1)");

    expect(desktopOpened).toEqual([
      "https://paseo.sh/docs",
      "vscode://vscode-remote/ssh-remote+box/repo",
      workspaceLink,
    ]);
    expect(internalOpened).toEqual([{ kind: "agent", serverId: "srv-1", agentId: "agent-2" }]);
    expect(browserOpened).toEqual([]);
  });

  it("delegates web and custom app links to window.open on browser Web and navigates paseo:// in-app", async () => {
    const browserOpened: string[] = [];
    const internalOpened: PaseoInternalLinkTarget[] = [];

    const open = createLinkOpener({
      isWeb: true,
      getDesktopOpenUrl: () => undefined,
      openBrowserWindow: (url) => browserOpened.push(url),
      openNativeUrl: vi.fn(),
      authorizeMobileExternalProtocol: vi.fn(async () => false),
      openInternalLink: (target) => internalOpened.push(target),
    });

    await open("https://paseo.sh/docs");
    await open("vscode://file/tmp/a.ts");
    await open("paseo://settings/general");
    await open(workspaceLink);
    await open("paseo://app/chat");
    await open("ms-msdt:/id");

    expect(browserOpened).toEqual(["https://paseo.sh/docs", "vscode://file/tmp/a.ts"]);
    expect(internalOpened).toEqual([{ kind: "route", route: "/settings/general" }]);
  });

  it("runs mobile consent authorization for custom schemes, opens http(s) directly, and routes paseo:// in-app on Mobile", async () => {
    const nativeOpened: string[] = [];
    const internalOpened: PaseoInternalLinkTarget[] = [];
    const authorizationRequests: string[] = [];
    const allowedSchemes = new Set<string>(["obsidian:"]);

    const open = createLinkOpener({
      isWeb: false,
      getDesktopOpenUrl: () => undefined,
      openBrowserWindow: vi.fn(),
      openNativeUrl: async (url) => {
        nativeOpened.push(url);
      },
      authorizeMobileExternalProtocol: async (url) => {
        authorizationRequests.push(url);
        return allowedSchemes.has(new URL(url).protocol);
      },
      openInternalLink: (target) => internalOpened.push(target),
    });

    await open("https://paseo.sh/docs");
    await open("paseo://h/srv-1/workspace/ws-1");
    await open(workspaceLink);
    await open("paseo://pair#offer=secret");
    await open("intent://scan");
    await open("mailto:person@example.com");
    await open("obsidian://open?vault=notes");

    expect(internalOpened).toEqual([{ kind: "workspace", serverId: "srv-1", workspaceId: "ws-1" }]);
    expect(authorizationRequests).toEqual([
      "mailto:person@example.com",
      "obsidian://open?vault=notes",
    ]);
    expect(nativeOpened).toEqual(["https://paseo.sh/docs", "obsidian://open?vault=notes"]);
  });

  it("propagates native open failures to callers such as plugins and ExternalLink", async () => {
    const open = createLinkOpener({
      isWeb: false,
      getDesktopOpenUrl: () => undefined,
      openBrowserWindow: vi.fn(),
      openNativeUrl: async () => {
        throw new Error("No Activity found to handle Intent");
      },
      authorizeMobileExternalProtocol: async () => true,
      openInternalLink: vi.fn(),
    });

    await expect(open("obsidian://open?vault=notes")).rejects.toThrow(
      "No Activity found to handle Intent",
    );
  });
});
