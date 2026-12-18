import { describe, expect, it } from "vitest";
import { classifyLink, normalizePersistedExternalProtocol } from "./link-classification.js";

describe("link classification", () => {
  it("classifies http and https URLs as web", () => {
    expect(classifyLink("http://example.com/path")).toEqual({
      kind: "web",
      protocol: "http:",
      url: "http://example.com/path",
    });
    expect(classifyLink("HTTPS://example.com/docs#top")).toEqual({
      kind: "web",
      protocol: "https:",
      url: "https://example.com/docs#top",
    });
  });

  it("classifies navigable paseo:// URLs as internal", () => {
    expect(classifyLink("paseo://h/server-1/agent/agent-2")).toEqual({
      kind: "internal",
      url: "paseo://h/server-1/agent/agent-2",
      target: { kind: "agent", serverId: "server-1", agentId: "agent-2" },
    });
    expect(classifyLink("paseo://h/server-1/workspace/ws-9")).toEqual({
      kind: "internal",
      url: "paseo://h/server-1/workspace/ws-9",
      target: { kind: "workspace", serverId: "server-1", workspaceId: "ws-9" },
    });
    expect(classifyLink("paseo://settings/general")).toEqual({
      kind: "internal",
      url: "paseo://settings/general",
      target: { kind: "route", route: "/settings/general" },
    });
    const workspaceLink = "paseo://h/srv_1/open-workspace?path=%2Frepo%2Fmy+worktree";
    expect(classifyLink(workspaceLink)).toEqual({
      kind: "internal",
      url: workspaceLink,
      target: { kind: "workspace-path", target: { serverId: "srv_1", path: "/repo/my worktree" } },
    });
  });

  it("blocks unroutable or sensitive paseo:// URLs without falling through to external-protocol", () => {
    for (const candidate of [
      "paseo://app/chat",
      "paseo://pair#offer=secret",
      "paseo://pair#connect=secret",
      "paseo://agent/abc",
      "paseo://unknown",
      "paseo://h/srv_1/open-workspace?path=%2Frepo&endpoint=example.com",
      "paseo://h/srv_1/open-workspace?path=%2Frepo%2F..%2Fother",
      "PASEO://settings/not-a-section",
    ]) {
      expect(classifyLink(candidate), `expected unroutable-internal for ${candidate}`).toEqual({
        kind: "block",
        protocol: "paseo:",
        reason: "unroutable-internal",
      });
    }
  });

  it("hard-blocks dangerous schemes across Desktop, Web, and Mobile", () => {
    const blocked = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<h1>hi</h1>",
      "blob:https://example.com/123",
      "about:blank",
      "about:srcdoc",
      "file:///etc/passwd",
      "FILE://server/share/run.exe",
      "smb://attacker/share/payload.exe",
      "afp://attacker/share",
      "nfs://attacker/export",
      "ms-msdt:/id%20PCWDiagnostic",
      "MS-MSDT:/id%20PCWDiagnostic",
      "search-ms:query=test",
      "ms-appinstaller:?source=https://evil.example/app.msix",
      "mhtml:https://example.com/page.mht!file.html",
      "intent://scan/#Intent;scheme=zxing;package=com.google.zxing.client.android;end",
      "content://com.android.contacts/contacts/1",
      "android-app://com.example.app/https/example.com",
    ];

    for (const candidate of blocked) {
      const classified = classifyLink(candidate);
      expect(classified.kind, `expected block for ${candidate}`).toBe("block");
      if (classified.kind === "block") {
        expect(classified.reason).toBe("blocked-scheme");
      }
    }
  });

  it("blocks invalid or relative values", () => {
    for (const candidate of ["/relative/path", "not a url", "", null, undefined, 42]) {
      expect(classifyLink(candidate)).toEqual({
        kind: "block",
        protocol: null,
        reason: "invalid",
      });
    }
  });

  it("classifies custom app schemes as external-protocol with lowercase protocol", () => {
    expect(classifyLink("VSCODE://vscode-remote/ssh-remote+box/home/user/app")).toEqual({
      kind: "external-protocol",
      protocol: "vscode:",
      url: "vscode://vscode-remote/ssh-remote+box/home/user/app",
    });
    expect(classifyLink("cursor://file/tmp/a.ts:10:2")).toEqual({
      kind: "external-protocol",
      protocol: "cursor:",
      url: "cursor://file/tmp/a.ts:10:2",
    });
    expect(classifyLink("obsidian://open?vault=notes")).toEqual({
      kind: "external-protocol",
      protocol: "obsidian:",
      url: "obsidian://open?vault=notes",
    });
    expect(classifyLink("mailto:dev@example.com")).toEqual({
      kind: "external-protocol",
      protocol: "mailto:",
      url: "mailto:dev@example.com",
    });
  });

  it("validates persisted external protocols strictly", () => {
    expect(normalizePersistedExternalProtocol(" VSCODE: ")).toBe("vscode:");
    expect(normalizePersistedExternalProtocol("custom+app-1.0:")).toBe("custom+app-1.0:");
    for (const invalid of [
      "http:",
      "https:",
      "paseo:",
      "file:",
      "javascript:",
      "ms-msdt:",
      "intent:",
      "content:",
      "android-app:",
      "bad scheme",
      "vscode",
      "",
    ]) {
      expect(normalizePersistedExternalProtocol(invalid)).toBeNull();
    }
  });
});
