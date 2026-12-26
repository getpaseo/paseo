import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExternalProtocolPolicy } from "./external-protocol-policy.js";
import { createExternalUrlOpener } from "./opener.js";

const tempDirs: string[] = [];

async function createTempPolicy(
  prompt = vi.fn(async () => ({ allowed: false, alwaysAllow: false })),
) {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), "paseo-opener-test-"));
  tempDirs.push(userDataPath);
  return {
    prompt,
    policy: createExternalProtocolPolicy({ userDataPath, prompt }),
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function windowOpenDetails(
  url: string,
  postBody?: { contentType: string; data: Array<{ type: "rawData"; bytes: Buffer }> },
) {
  return {
    url,
    postBody,
    frameName: "_blank",
    features: "",
    disposition: "new-window" as const,
    referrer: { url: "https://example.com/", policy: "default" as const },
  };
}

describe("desktop unified opener", () => {
  it("opens web URLs, routes custom protocols through consent, routes internal paseo:// in-app, and ignores blocked URLs", async () => {
    const openedExternal: string[] = [];
    const openedInternal: Array<{ target: PaseoInternalLinkTarget; parentWindow: unknown }> = [];
    const prompt = vi
      .fn()
      .mockResolvedValueOnce({ allowed: true, alwaysAllow: true })
      .mockResolvedValueOnce({ allowed: false, alwaysAllow: false });
    const { policy } = await createTempPolicy(prompt);
    const parentWindow = { id: "win-a" } as never;

    const opener = createExternalUrlOpener({
      openExternal: async (url) => {
        openedExternal.push(url);
      },
      openInternal: async (target, options) => {
        openedInternal.push({ target, parentWindow: options?.parentWindow ?? null });
      },
      policy,
      trustedOrigin: "paseo://app",
    });

    // Web URL opens externally without prompting.
    expect(await opener.open("https://example.com/docs#install")).toBe(true);
    expect(openedExternal).toEqual(["https://example.com/docs#install"]);
    expect(prompt).not.toHaveBeenCalled();

    // Custom scheme prompts once, remembers vscode:, and opens externally.
    expect(await opener.open("vscode://vscode-remote/ssh-remote+box/repo", { parentWindow })).toBe(
      true,
    );
    expect(await opener.open("vscode://file/tmp/a.ts", { parentWindow })).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(openedExternal).toEqual([
      "https://example.com/docs#install",
      "vscode://vscode-remote/ssh-remote+box/repo",
      "vscode://file/tmp/a.ts",
    ]);

    // Cancelled custom scheme resolves false without throwing or calling openExternal.
    expect(await opener.open("cursor://file/tmp/b.ts", { parentWindow })).toBe(false);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(openedExternal).toHaveLength(3);

    // Navigable paseo:// URLs route internally to the sender window without prompting or touching OS.
    expect(await opener.open("paseo://h/srv-1/agent/agent-2", { parentWindow })).toBe(true);
    expect(await opener.open("paseo://settings/general", { parentWindow })).toBe(true);
    expect(openedInternal).toEqual([
      {
        target: { kind: "agent", serverId: "srv-1", agentId: "agent-2" },
        parentWindow,
      },
      {
        target: { kind: "route", route: "/settings/general" },
        parentWindow,
      },
    ]);
    expect(openedExternal).toHaveLength(3);

    // Hard-blocked, invalid, and unroutable paseo:// URLs resolve false cleanly.
    for (const input of [
      "file:///private/data",
      "javascript:alert(1)",
      "paseo://pair#offer=secret",
      "paseo://app/chat",
      "paseo://unknown",
      "ms-msdt:/id%20PCWDiagnostic",
      "intent://scan",
      "/docs",
      null,
    ]) {
      expect(await opener.open(input), `expected false for ${String(input)}`).toBe(false);
    }

    expect(openedExternal).toHaveLength(3);
    expect(openedInternal).toHaveLength(2);
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      scenario: "a web form submission with a POST body",
      url: "https://example.com/submit",
      postBody: {
        contentType: "application/x-www-form-urlencoded",
        data: [{ type: "rawData" as const, bytes: Buffer.from("name=Paseo") }],
      },
    },
    { scenario: "an about:blank popup", url: "about:blank" },
    { scenario: "an empty-URL popup", url: "" },
  ])("keeps $scenario in Electron", async ({ url, postBody }) => {
    const opened: string[] = [];
    const { policy, prompt } = await createTempPolicy();
    const opener = createExternalUrlOpener({
      openExternal: async (externalUrl) => {
        opened.push(externalUrl);
      },
      openInternal: async () => {},
      policy,
      trustedOrigin: "paseo://app",
    });

    const result = opener.handleWindowOpen(windowOpenDetails(url, postBody), (error) => {
      throw error;
    });

    expect(result).toEqual({
      action: "allow",
      overrideBrowserWindowOptions: {
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          webSecurity: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          nodeIntegrationInWorker: false,
          webviewTag: false,
          allowRunningInsecureContent: false,
        },
      },
    });
    if (result.action !== "allow" || !result.overrideBrowserWindowOptions?.webPreferences) {
      throw new Error("expected an allow result with override webPreferences");
    }
    expect(result.overrideBrowserWindowOptions.webPreferences).not.toHaveProperty("preload");
    expect(result.overrideBrowserWindowOptions.webPreferences).not.toHaveProperty(
      "additionalArguments",
    );
    expect(opened).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("handles window.open for custom schemes and internal paseo:// links without creating popups", async () => {
    const openedExternal: string[] = [];
    const openedInternal: PaseoInternalLinkTarget[] = [];
    const prompt = vi.fn().mockResolvedValueOnce({ allowed: true, alwaysAllow: true });
    const { policy } = await createTempPolicy(prompt);
    const opener = createExternalUrlOpener({
      openExternal: async (url) => {
        openedExternal.push(url);
      },
      openInternal: async (target) => {
        openedInternal.push(target);
      },
      policy,
      trustedOrigin: "paseo://app",
    });

    expect(
      opener.handleWindowOpen(windowOpenDetails("vscode://file/a.ts"), (error) => {
        throw error;
      }),
    ).toEqual({ action: "deny" });
    await vi.waitFor(() => expect(openedExternal).toEqual(["vscode://file/a.ts"]));

    expect(
      opener.handleWindowOpen(windowOpenDetails("paseo://h/s1/workspace/w1"), (error) => {
        throw error;
      }),
    ).toEqual({ action: "deny" });
    await vi.waitFor(() =>
      expect(openedInternal).toEqual([{ kind: "workspace", serverId: "s1", workspaceId: "w1" }]),
    );
  });

  it("allows same-origin main-window navigations and intercepts cross-origin, custom, internal, and file navigations", async () => {
    const openedExternal: string[] = [];
    const openedInternal: PaseoInternalLinkTarget[] = [];
    const prompt = vi.fn().mockResolvedValueOnce({ allowed: true, alwaysAllow: false });
    const { policy } = await createTempPolicy(prompt);
    const opener = createExternalUrlOpener({
      openExternal: async (url) => {
        openedExternal.push(url);
      },
      openInternal: async (target) => {
        openedInternal.push(target);
      },
      policy,
      trustedOrigin: "paseo://app",
    });

    // Same-origin navigation (e.g. reload) is allowed untouched.
    const sameOriginEvent = { preventDefault: vi.fn() };
    opener.handleWillNavigate(sameOriginEvent, "paseo://app/settings", (error) => {
      throw error;
    });
    expect(sameOriginEvent.preventDefault).not.toHaveBeenCalled();

    // Cross-origin https navigation is prevented and sent to system browser.
    const webEvent = { preventDefault: vi.fn() };
    opener.handleWillNavigate(webEvent, "https://example.com/docs", (error) => {
      throw error;
    });
    expect(webEvent.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(openedExternal).toEqual(["https://example.com/docs"]));

    // Internal paseo://h/... navigation is prevented (so origin stays paseo://app) and routed in-app.
    const internalEvent = { preventDefault: vi.fn() };
    opener.handleWillNavigate(internalEvent, "paseo://h/s1/agent/a1", (error) => {
      throw error;
    });
    expect(internalEvent.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(openedInternal).toEqual([{ kind: "agent", serverId: "s1", agentId: "a1" }]),
    );

    // Custom scheme navigation is prevented and goes through consent policy.
    const customEvent = { preventDefault: vi.fn() };
    opener.handleWillNavigate(customEvent, "vscode://file/a.ts", (error) => {
      throw error;
    });
    expect(customEvent.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(openedExternal).toEqual(["https://example.com/docs", "vscode://file/a.ts"]),
    );

    // Dropped file:// URL is prevented and never opens externally.
    const fileEvent = { preventDefault: vi.fn() };
    opener.handleWillNavigate(fileEvent, "file:///etc/passwd", (error) => {
      throw error;
    });
    expect(fileEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(openedExternal).toHaveLength(2);
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});
