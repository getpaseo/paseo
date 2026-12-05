import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

describe("desktop opener", () => {
  it("passes a canonical web URL to its external owner", async () => {
    const opened: string[] = [];
    const { policy } = await createTempPolicy();
    const { open } = createExternalUrlOpener({
      open: async (url) => {
        opened.push(url);
      },
      policy,
    });

    await open("https://example.com/docs#install");

    expect(opened).toEqual(["https://example.com/docs#install"]);
  });

  it("does not hand non-web or relative URLs to the external owner", async () => {
    const opened: string[] = [];
    const { policy } = await createTempPolicy();
    const { open } = createExternalUrlOpener({
      open: async (url) => {
        opened.push(url);
      },
      policy,
    });

    for (const input of [
      "file:///private/data",
      "javascript:alert(1)",
      "paseo://settings",
      "/docs",
      null,
    ]) {
      await expect(open(input)).rejects.toThrow("Only HTTP(S) URLs can open externally.");
    }

    expect(opened).toEqual([]);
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
    { scenario: "a non-web popup", url: "about:blank" },
  ])("keeps $scenario in Electron", async ({ url, postBody }) => {
    const opened: string[] = [];
    const { policy, prompt } = await createTempPolicy();
    const { handleWindowOpen } = createExternalUrlOpener({
      open: async (externalUrl) => {
        opened.push(externalUrl);
      },
      policy,
    });

    const result = handleWindowOpen(windowOpenDetails(url, postBody), (error) => {
      throw error;
    });

    expect(result).toEqual({ action: "allow" });
    expect(opened).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("denies child window creation and routes custom app schemes through the consent policy", async () => {
    const opened: string[] = [];
    const prompt = vi
      .fn()
      .mockResolvedValueOnce({ allowed: true, alwaysAllow: true })
      .mockResolvedValueOnce({ allowed: false, alwaysAllow: false });
    const { policy } = await createTempPolicy(prompt);
    const { handleWindowOpen } = createExternalUrlOpener({
      open: async (externalUrl) => {
        opened.push(externalUrl);
      },
      policy,
    });

    // Approved custom scheme opens externally with no Electron popup window.
    const first = handleWindowOpen(
      windowOpenDetails("vscode://vscode-remote/ssh-remote+box/home/user/repo"),
      (error) => {
        throw error;
      },
    );
    expect(first).toEqual({ action: "deny" });
    await vi.waitFor(() =>
      expect(opened).toEqual(["vscode://vscode-remote/ssh-remote+box/home/user/repo"]),
    );
    expect(prompt).toHaveBeenCalledTimes(1);

    // Second open for remembered scheme succeeds without prompting again.
    const second = handleWindowOpen(windowOpenDetails("vscode://file/tmp/a.ts"), (error) => {
      throw error;
    });
    expect(second).toEqual({ action: "deny" });
    await vi.waitFor(() =>
      expect(opened).toEqual([
        "vscode://vscode-remote/ssh-remote+box/home/user/repo",
        "vscode://file/tmp/a.ts",
      ]),
    );
    expect(prompt).toHaveBeenCalledTimes(1);

    // Denied custom scheme neither spawns a popup nor calls owner.open.
    const third = handleWindowOpen(windowOpenDetails("cursor://file/tmp/b.ts"), (error) => {
      throw error;
    });
    expect(third).toEqual({ action: "deny" });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(opened).toHaveLength(2);
  });

  it("denies hard-blocked schemes without spawning a popup, prompting, or opening externally", async () => {
    const opened: string[] = [];
    const { policy, prompt } = await createTempPolicy();
    const { handleWindowOpen } = createExternalUrlOpener({
      open: async (externalUrl) => {
        opened.push(externalUrl);
      },
      policy,
    });

    const postBody = {
      contentType: "application/x-www-form-urlencoded",
      data: [{ type: "rawData" as const, bytes: Buffer.from("a=1") }],
    };

    for (const url of [
      "file:///etc/passwd",
      "ms-msdt:/id%20PCWDiagnostic",
      "search-ms:query=test",
      "ms-appinstaller:?source=https://evil.example/a.msix",
      "smb://attacker/share/a.exe",
      "afp://attacker/share",
      "nfs://attacker/export",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://example.com/123",
      "about:srcdoc",
      "vbscript:msgbox(1)",
      "paseo://settings",
    ]) {
      expect(
        handleWindowOpen(windowOpenDetails(url), () => {}),
        `expected deny for ${url}`,
      ).toEqual({ action: "deny" });
      expect(
        handleWindowOpen(windowOpenDetails(url, postBody), () => {}),
        `expected deny with postBody for ${url}`,
      ).toEqual({ action: "deny" });
    }

    expect(prompt).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });
});
