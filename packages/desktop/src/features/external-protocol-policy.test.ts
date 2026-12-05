import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyExternalProtocol,
  createExternalProtocolPolicy,
  type ExternalProtocolPromptRequest,
  type ExternalProtocolPromptResult,
} from "./external-protocol-policy.js";

const tempDirs: string[] = [];

async function createTempUserData(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-external-protocol-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("external protocol classification", () => {
  it("always allows http and https URLs", () => {
    expect(classifyExternalProtocol("http://example.com/path")).toEqual({
      kind: "allow",
      protocol: "http:",
      url: "http://example.com/path",
    });
    expect(classifyExternalProtocol("HTTPS://example.com/docs#top")).toEqual({
      kind: "allow",
      protocol: "https:",
      url: "https://example.com/docs#top",
    });
  });

  it("hard-blocks dangerous, internal, and invalid URLs without prompting", () => {
    const blocked = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "blob:https://example.com/123",
      "about:blank",
      "about:srcdoc",
      "file:///etc/passwd",
      "FILE://server/share/run.exe",
      "vbscript:msgbox(1)",
      "paseo://agent/abc",
      "PASEO://settings",
      "ms-msdt:/id%20PCWDiagnostic",
      "MS-MSDT:/id%20PCWDiagnostic",
      "search-ms:query=test",
      "ms-appinstaller:?source=https://evil.example/app.msix",
      "smb://attacker/share/payload.exe",
      "afp://attacker/share",
      "nfs://attacker/export",
      "/relative/path",
      "not a url",
      "",
      null,
      undefined,
      42,
    ];

    for (const candidate of blocked) {
      expect(
        classifyExternalProtocol(candidate).kind,
        `expected block for ${String(candidate)}`,
      ).toBe("block");
    }
  });

  it("classifies custom app URI schemes as prompt with normalized lowercase protocol", () => {
    expect(classifyExternalProtocol("VSCODE://vscode-remote/ssh-remote+box/home/user/app")).toEqual(
      {
        kind: "prompt",
        protocol: "vscode:",
        url: "vscode://vscode-remote/ssh-remote+box/home/user/app",
      },
    );
    expect(classifyExternalProtocol("cursor://file/tmp/a.ts:10:2")).toEqual({
      kind: "prompt",
      protocol: "cursor:",
      url: "cursor://file/tmp/a.ts:10:2",
    });
    expect(classifyExternalProtocol("zed://file/tmp/a.ts")).toEqual({
      kind: "prompt",
      protocol: "zed:",
      url: "zed://file/tmp/a.ts",
    });
    expect(classifyExternalProtocol("obsidian://open?vault=notes")).toEqual({
      kind: "prompt",
      protocol: "obsidian:",
      url: "obsidian://open?vault=notes",
    });
    expect(classifyExternalProtocol("mid:msg-id@example.com")).toEqual({
      kind: "prompt",
      protocol: "mid:",
      url: "mid:msg-id@example.com",
    });
  });
});

describe("external protocol policy", () => {
  it("allows http/https without prompting and blocks dangerous schemes without prompting", async () => {
    const userDataPath = await createTempUserData();
    const prompt =
      vi.fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>();
    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    expect(await policy.authorize("https://paseo.sh/docs")).toBe(true);
    expect(await policy.authorize("http://localhost:3000")).toBe(true);
    expect(await policy.authorize("file:///etc/passwd")).toBe(false);
    expect(await policy.authorize("ms-msdt:/id%20PCWDiagnostic")).toBe(false);
    expect(await policy.authorize("paseo://app/chat")).toBe(false);
    expect(await policy.authorize("javascript:alert(1)")).toBe(false);
    expect(await policy.authorize("not-a-url")).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("prompts for custom schemes with full URL and normalized protocol, allowing once without persisting", async () => {
    const userDataPath = await createTempUserData();
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockResolvedValue({ allowed: true, alwaysAllow: false });
    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    const first = await policy.authorize("VSCODE://vscode-remote/ssh-remote+box/repo");
    const second = await policy.authorize("vscode://file/tmp/other.ts");

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt).toHaveBeenNthCalledWith(1, {
      protocol: "vscode:",
      url: "vscode://vscode-remote/ssh-remote+box/repo",
      parentWindow: null,
    });
    expect(await policy.listAllowedProtocols()).toEqual([]);
  });

  it("denies on cancel and never persists even if alwaysAllow checkbox was checked", async () => {
    const userDataPath = await createTempUserData();
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockResolvedValue({ allowed: false, alwaysAllow: true });
    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    expect(await policy.authorize("cursor://file/tmp/a.ts")).toBe(false);
    expect(await policy.listAllowedProtocols()).toEqual([]);

    // Next attempt must still prompt.
    expect(await policy.authorize("cursor://file/tmp/a.ts")).toBe(false);
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it("remembers 'Always allow' per normalized scheme across restarts and supports reset", async () => {
    const userDataPath = await createTempUserData();
    const prompt1 = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockResolvedValueOnce({ allowed: true, alwaysAllow: true })
      .mockResolvedValueOnce({ allowed: true, alwaysAllow: true });

    const policy1 = createExternalProtocolPolicy({ userDataPath, prompt: prompt1 });
    expect(await policy1.authorize("VSCODE://file/a.ts")).toBe(true);
    expect(await policy1.authorize("vscode://file/b.ts")).toBe(true);
    expect(await policy1.authorize("zed://file/c.ts")).toBe(true);
    expect(prompt1).toHaveBeenCalledTimes(2);
    expect(await policy1.listAllowedProtocols()).toEqual(["vscode:", "zed:"]);

    // New policy instance reading from the same userData directory remembers both schemes.
    const prompt2 = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockResolvedValue({ allowed: false, alwaysAllow: false });
    const policy2 = createExternalProtocolPolicy({ userDataPath, prompt: prompt2 });

    expect(await policy2.listAllowedProtocols()).toEqual(["vscode:", "zed:"]);
    expect(await policy2.authorize("vscode://file/d.ts")).toBe(true);
    expect(await policy2.authorize("ZED://file/e.ts")).toBe(true);
    expect(prompt2).not.toHaveBeenCalled();

    // Resetting clears persisted approvals and causes subsequent opens to prompt again.
    await policy2.resetAllowedProtocols();
    expect(await policy2.listAllowedProtocols()).toEqual([]);
    expect(await policy2.authorize("vscode://file/f.ts")).toBe(false);
    expect(prompt2).toHaveBeenCalledTimes(1);

    // A fresh instance after reset also sees an empty list.
    const policy3 = createExternalProtocolPolicy({ userDataPath, prompt: prompt2 });
    expect(await policy3.listAllowedProtocols()).toEqual([]);
  });

  it("ignores tampered hard-blocked schemes or corrupt JSON on disk (fail closed)", async () => {
    const userDataPath = await createTempUserData();
    const filePath = path.join(userDataPath, "external-protocols.json");

    // Tampered file trying to pre-approve hard-blocked schemes plus a valid uppercase one.
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        allowedProtocols: ["file:", "MS-MSDT:", "paseo:", "VSCODE:", "bad scheme"],
      }),
      "utf8",
    );

    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockResolvedValue({ allowed: false, alwaysAllow: false });
    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    expect(await policy.listAllowedProtocols()).toEqual(["vscode:"]);
    expect(await policy.authorize("file:///etc/passwd")).toBe(false);
    expect(await policy.authorize("ms-msdt:/id%20PCWDiagnostic")).toBe(false);
    expect(await policy.authorize("vscode://file/a.ts")).toBe(true);
    expect(prompt).not.toHaveBeenCalled();

    // Corrupt JSON fails closed.
    await writeFile(filePath, "{not-valid-json", "utf8");
    const onStorageError = vi.fn();
    const corruptPolicy = createExternalProtocolPolicy({
      userDataPath,
      prompt,
      onStorageError,
    });
    expect(await corruptPolicy.listAllowedProtocols()).toEqual([]);
    expect(await corruptPolicy.authorize("vscode://file/a.ts")).toBe(false);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(onStorageError).toHaveBeenCalled();
  });

  it("handles concurrent same-scheme requests without double prompts or silent bypasses", async () => {
    const userDataPath = await createTempUserData();
    let resolveFirst!: (result: ExternalProtocolPromptResult) => void;
    let resolveSecond!: (result: ExternalProtocolPromptResult) => void;

    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<ExternalProtocolPromptResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ExternalProtocolPromptResult>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    // Case 1: One-time allow for URL A must NOT silently allow a concurrent different URL B.
    const reqA = policy.authorize("vscode://safe/path");
    const reqDuplicateA = policy.authorize("vscode://safe/path");
    const reqB = policy.authorize("vscode://attacker/evil");

    // Wait for prompt 1 to be active.
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    // Exact duplicate in-flight URL is rejected immediately without stacking dialogs.
    expect(await reqDuplicateA).toBe(false);

    resolveFirst({ allowed: true, alwaysAllow: false });
    expect(await reqA).toBe(true);

    // URL B must still get its own prompt because URL A was one-time only.
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(prompt).toHaveBeenNthCalledWith(2, {
      protocol: "vscode:",
      url: "vscode://attacker/evil",
      parentWindow: null,
    });
    resolveSecond({ allowed: false, alwaysAllow: false });
    expect(await reqB).toBe(false);
  });

  it("reuses persisted 'Always allow' for queued concurrent requests on the same scheme", async () => {
    const userDataPath = await createTempUserData();
    let resolveFirst!: (result: ExternalProtocolPromptResult) => void;
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<ExternalProtocolPromptResult>((resolve) => {
            resolveFirst = resolve;
          }),
      );

    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    const reqA = policy.authorize("cursor://file/one.ts");
    const reqB = policy.authorize("cursor://file/two.ts");

    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    resolveFirst({ allowed: true, alwaysAllow: true });

    expect(await reqA).toBe(true);
    expect(await reqB).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("does not resurrect cleared approvals if reset runs while a prompt is in-flight", async () => {
    const userDataPath = await createTempUserData();
    let resolvePrompt!: (result: ExternalProtocolPromptResult) => void;
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<ExternalProtocolPromptResult>((resolve) => {
            resolvePrompt = resolve;
          }),
      );

    const policy = createExternalProtocolPolicy({ userDataPath, prompt });
    const req = policy.authorize("vscode://file/a.ts");
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));

    await policy.resetAllowedProtocols();
    resolvePrompt({ allowed: true, alwaysAllow: true });
    expect(await req).toBe(true);
    expect(await policy.listAllowedProtocols()).toEqual([]);

    const saved = JSON.parse(
      await readFile(path.join(userDataPath, "external-protocols.json"), "utf8"),
    );
    expect(saved.allowedProtocols).toEqual([]);
  });

  it("fails closed if the prompt rejects", async () => {
    const userDataPath = await createTempUserData();
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockRejectedValue(new Error("dialog failed"));

    const policy = createExternalProtocolPolicy({ userDataPath, prompt });
    expect(await policy.authorize("vscode://file/a.ts")).toBe(false);
    expect(await policy.listAllowedProtocols()).toEqual([]);
  });
});
