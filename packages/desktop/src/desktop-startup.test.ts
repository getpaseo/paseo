import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { classifySecondInstanceLaunch, runDesktopStartup } from "./desktop-startup";

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-second-instance-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("desktop startup", () => {
  it("runs CLI passthrough before GUI login-shell env inheritance", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return true;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli"]);
  });

  it("keeps login-shell env inheritance on normal GUI startup", async () => {
    const calls: string[] = [];
    await runDesktopStartup({
      hasPendingGuiLaunchRequest: false,
      runCliPassthroughIfRequested: vi.fn(async () => {
        calls.push("cli");
        return false;
      }),
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(calls).toEqual(["cli", "env", "gui"]);
  });

  it("does not route open-project launches through CLI passthrough", async () => {
    const runCliPassthroughIfRequested = vi.fn(async () => true);
    const calls: string[] = [];

    await runDesktopStartup({
      hasPendingGuiLaunchRequest: true,
      runCliPassthroughIfRequested,
      inheritLoginShellEnv: vi.fn(() => calls.push("env")),
      bootstrapGui: vi.fn(async () => {
        calls.push("gui");
      }),
    });

    expect(runCliPassthroughIfRequested).not.toHaveBeenCalled();
    expect(calls).toEqual(["env", "gui"]);
  });
});

describe("classifySecondInstanceLaunch", () => {
  it("prefers forwarded launchArgs over Chromium's reordered commandLine", () => {
    const project = createTempDir();

    expect(
      classifySecondInstanceLaunch({
        commandLine: ["Paseo.exe", "--allow-file-access-from-files", "paseo://settings/shortcuts"],
        workingDirectory: project,
        additionalData: { launchArgs: ["."] },
      }),
    ).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("falls back to commandLine for a legacy build opening a folder behind Chromium switches", () => {
    const project = createTempDir();

    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--secure-schemes=paseo",
          "--user-data-dir=C:\\Users\\test\\AppData\\Roaming\\Paseo",
          project,
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("falls back to commandLine for a legacy build passing --open-project", () => {
    const project = createTempDir();

    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--open-project",
          project,
          "extra",
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({ kind: "open-project", resolvedPath: project });
  });

  it("falls back to commandLine for a legacy build opening a paseo:// deep link", () => {
    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--original-process-start-time=12345",
          "paseo://settings/shortcuts",
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({
      kind: "internal-link",
      target: { kind: "route", route: "/settings/shortcuts" },
    });
  });

  it("handles a legacy bare relaunch with only Chromium switches without crashing", () => {
    expect(
      classifySecondInstanceLaunch({
        commandLine: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--original-process-start-time=12345",
        ],
        workingDirectory: tmpdir(),
        additionalData: null,
      }),
    ).toEqual({ kind: "cli", argv: [] });

    expect(
      classifySecondInstanceLaunch({
        commandLine: ["C:\\Program Files\\Paseo\\Paseo.exe"],
        workingDirectory: tmpdir(),
        additionalData: {},
      }),
    ).toEqual({ kind: "cli", argv: [] });
  });
});
