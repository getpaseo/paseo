import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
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

describe("desktop external protocol policy (filesystem persistence)", () => {
  it("allows http/https without prompting and refuses dangerous or internal paseo:// URLs", async () => {
    const userDataPath = await createTempUserData();
    const prompt =
      vi.fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>();
    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    expect(await policy.authorize("https://paseo.sh/docs")).toBe(true);
    expect(await policy.authorize("http://localhost:3000")).toBe(true);
    expect(await policy.authorize("file:///etc/passwd")).toBe(false);
    expect(await policy.authorize("ms-msdt:/id%20PCWDiagnostic")).toBe(false);
    expect(await policy.authorize("paseo://h/s1/agent/a1")).toBe(false);
    expect(await policy.authorize("paseo://app/chat")).toBe(false);
    expect(await policy.authorize("javascript:alert(1)")).toBe(false);
    expect(await policy.authorize("not-a-url")).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("remembers 'Always allow' per normalized scheme on disk across restarts and supports reset", async () => {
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

    const saved = JSON.parse(
      await readFile(path.join(userDataPath, "external-protocols.json"), "utf8"),
    );
    expect(saved).toEqual({ version: 1, allowedProtocols: [] });
  });

  it("ignores tampered hard-blocked schemes or corrupt JSON on disk (fail closed)", async () => {
    const userDataPath = await createTempUserData();
    const filePath = path.join(userDataPath, "external-protocols.json");

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        allowedProtocols: ["file:", "MS-MSDT:", "paseo:", "intent:", "VSCODE:", "bad scheme"],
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

  it("forwards parentWindow into the desktop prompter", async () => {
    const userDataPath = await createTempUserData();
    const fakeWindow = { id: "window-2" } as never;
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockResolvedValue({ allowed: true, alwaysAllow: false });
    const policy = createExternalProtocolPolicy({ userDataPath, prompt });

    expect(await policy.authorize("vscode://file/a.ts", { parentWindow: fakeWindow })).toBe(true);
    expect(prompt).toHaveBeenCalledWith({
      protocol: "vscode:",
      url: "vscode://file/a.ts",
      parentWindow: fakeWindow,
    });
  });
});
