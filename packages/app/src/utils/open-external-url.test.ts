import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { describe, expect, it, vi } from "vitest";
import { createMobileExternalProtocolRuntime } from "@/external-protocol/internal/mobile-policy";
import { createLinkOpener, openExternalUrl } from "./open-external-url";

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
    await open("paseo://pair#offer=secret");
    await open("javascript:alert(1)");

    expect(desktopOpened).toEqual([
      "https://paseo.sh/docs",
      "vscode://vscode-remote/ssh-remote+box/repo",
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
    await open("paseo://app/chat");
    await open("ms-msdt:/id");

    expect(browserOpened).toEqual(["https://paseo.sh/docs", "vscode://file/tmp/a.ts"]);
    expect(internalOpened).toEqual([{ kind: "route", route: "/settings/general" }]);
  });

  it("runs mobile consent policy for custom schemes, opens http(s) directly, and routes paseo:// in-app on Mobile", async () => {
    const nativeOpened: string[] = [];
    const internalOpened: PaseoInternalLinkTarget[] = [];
    const stored: string[] = [];
    const mobileRuntime = createMobileExternalProtocolRuntime({
      load: async () => [...stored],
      save: async (protocols) => {
        stored.splice(0, stored.length, ...protocols);
      },
    });

    const open = createLinkOpener({
      isWeb: false,
      getDesktopOpenUrl: () => undefined,
      openBrowserWindow: vi.fn(),
      openNativeUrl: async (url) => {
        nativeOpened.push(url);
      },
      authorizeMobileExternalProtocol: (url) => mobileRuntime.policy.authorize(url),
      openInternalLink: (target) => internalOpened.push(target),
    });

    await open("https://paseo.sh/docs");
    await open("paseo://h/srv-1/workspace/ws-1");
    await open("paseo://pair#offer=secret");
    await open("intent://scan");

    expect(nativeOpened).toEqual(["https://paseo.sh/docs"]);
    expect(internalOpened).toEqual([{ kind: "workspace", serverId: "srv-1", workspaceId: "ws-1" }]);

    // Cancelled custom scheme never reaches Linking.openURL.
    const cancelled = open("mailto:person@example.com");
    await vi.waitFor(() => expect(mobileRuntime.prompts.getPending()).not.toBeNull());
    mobileRuntime.prompts.answer(mobileRuntime.prompts.getPending()!.id, {
      allowed: false,
      alwaysAllow: false,
    });
    await cancelled;
    expect(nativeOpened).toEqual(["https://paseo.sh/docs"]);

    // Approved custom scheme with alwaysAllow opens and remembers the scheme.
    const approved = open("obsidian://open?vault=notes");
    await vi.waitFor(() => expect(mobileRuntime.prompts.getPending()).not.toBeNull());
    mobileRuntime.prompts.answer(mobileRuntime.prompts.getPending()!.id, {
      allowed: true,
      alwaysAllow: true,
    });
    await approved;
    await open("obsidian://open?vault=second");

    expect(nativeOpened).toEqual([
      "https://paseo.sh/docs",
      "obsidian://open?vault=notes",
      "obsidian://open?vault=second",
    ]);
    expect(stored).toEqual(["obsidian:"]);
  });

  it("handles native open failures without rejecting", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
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

      await expect(open("obsidian://open?vault=notes")).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
