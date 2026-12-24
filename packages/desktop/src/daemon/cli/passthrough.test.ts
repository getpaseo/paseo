import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { getDesktopLaunchArgs } from "../../desktop-launch-args";
import { classifyDesktopLaunch } from "../../desktop-startup";
import { resolvePassthroughCliArgs, runPassthroughCli } from "./passthrough";

function parsePassthroughCliArgs(input: {
  argv: string[];
  isDefaultApp: boolean;
  forceCli: boolean;
}): string[] | null {
  return resolvePassthroughCliArgs({
    launch: classifyDesktopLaunch({ launchArgs: getDesktopLaunchArgs(input), cwd: process.cwd() }),
    forceCli: input.forceCli,
  });
}

describe("passthrough CLI", () => {
  it("returns null when no CLI args are provided", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("ignores macOS GUI launch arguments", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", "-psn_0_12345"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("ignores --no-sandbox injected by Linux wrapper", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "--no-sandbox", "status"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["status"]);
  });

  it("returns null when only --no-sandbox is present", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "--no-sandbox"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("ignores Linux desktop identity arguments injected by the Nix wrapper", () => {
    expect(
      parsePassthroughCliArgs({
        argv: [
          "/nix/store/electron/bin/electron",
          "/nix/store/paseo-desktop/share/paseo-desktop/electron-app",
          "--no-sandbox",
          "--class=paseo-desktop",
          "daemon",
          "status",
        ],
        isDefaultApp: true,
        forceCli: false,
      }),
    ).toEqual(["daemon", "status"]);
  });

  it("ignores Electron remote debugging switches", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "--remote-debugging-port=9233"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("opens the development app when Electron switches precede its entrypoint", () => {
    expect(
      parsePassthroughCliArgs({
        argv: [
          "/usr/bin/electron",
          "--no-sandbox",
          "--inspect=127.0.0.1:0",
          "/checkout/packages/desktop",
        ],
        isDefaultApp: true,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it("strips launcher switches that trail the command", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "daemon", "start", "--no-sandbox"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["daemon", "start"]);
  });

  it("preserves CLI flags for direct app invocations", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", "--version"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["--version"]);
  });

  it("preserves Electron-like values in a CLI command", () => {
    const command = ["terminal", "send-keys", "terminal-id", "--literal", "--"];
    const keys = ["--disable-gpu", "--inspect=0", "Enter"];

    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "--no-sandbox", ...command, ...keys],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual([...command, ...keys]);
  });

  it.each([
    ["a project folder", ["--open-project", tmpdir()]],
    ["a paseo:// link", ["paseo://settings/general"]],
  ])("leaves %s to the GUI, even from the shim", (_label, args) => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", ...args],
        isDefaultApp: false,
        forceCli: true,
      }),
    ).toBeNull();
  });

  it("forces CLI mode for shim launches even without args", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo"],
        isDefaultApp: false,
        forceCli: true,
      }),
    ).toEqual([]);
  });

  it("runs passthrough CLI through the programmatic entrypoint", async () => {
    const runCli = vi.fn(async () => 7);

    await expect(runPassthroughCli(["daemon", "set-password"], { runCli })).resolves.toBe(7);

    expect(runCli).toHaveBeenCalledWith(["daemon", "set-password"]);
  });
});
