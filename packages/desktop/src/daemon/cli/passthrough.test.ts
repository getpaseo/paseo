import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parsePassthroughCliArgs,
  parsePassthroughCliArgsFromArgv,
  runPassthroughCli,
} from "./passthrough";

const originalDefaultApp = process.defaultApp;
const originalDesktopCli = process.env.PASEO_DESKTOP_CLI;

function setDefaultApp(value: boolean): void {
  Object.defineProperty(process, "defaultApp", {
    configurable: true,
    value,
  });
}

describe("passthrough CLI", () => {
  afterEach(() => {
    setDefaultApp(originalDefaultApp);
    if (originalDesktopCli === undefined) {
      delete process.env.PASEO_DESKTOP_CLI;
    } else {
      process.env.PASEO_DESKTOP_CLI = originalDesktopCli;
    }
  });

  it("returns null when no CLI args are provided", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
  });

  it.each([
    ["--ozone-platform=x11"],
    ["--ozone-platform", "wayland"],
    ["--ozone-platform-hint=auto"],
  ])("keeps graphics arguments out of CLI passthrough (%s)", (...args) => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", ...args],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toBeNull();
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", ...args, "daemon", "status"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["daemon", "status"]);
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

  it.each([
    ["agent", "send", "ID", "--prompt", "--ozone-platform=x11 causes a blank window"],
    ["agent", "send", "ID", "--prompt", "--ozone-platform", "wayland"],
    ["agent", "send", "ID", "--prompt", "--no-sandbox"],
    ["agent", "send", "ID", "--", "--no-sandbox", "--class=example"],
  ])("preserves command data after launcher switches (%s)", (...args) => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "--no-sandbox", "--ozone-platform=x11", ...args],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(args);
  });

  it("preserves switch-shaped arguments after the Chromium delimiter", () => {
    const args = [
      "agent",
      "send",
      "ID",
      "--prompt",
      "--ozone-platform=wayland",
      "--",
      "--no-sandbox",
    ];
    expect(
      parsePassthroughCliArgs({
        argv: ["/usr/bin/Paseo", "--ozone-platform=x11", "--", ...args],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(args);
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

  it("passes --open-project through as a normal CLI arg", () => {
    expect(
      parsePassthroughCliArgs({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", "--open-project", "/tmp/project"],
        isDefaultApp: false,
        forceCli: false,
      }),
    ).toEqual(["--open-project", "/tmp/project"]);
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

  it("parses terminal args for direct app CLI passthrough", () => {
    setDefaultApp(false);
    delete process.env.PASEO_DESKTOP_CLI;

    expect(
      parsePassthroughCliArgsFromArgv([
        "/Applications/Paseo.app/Contents/MacOS/Paseo",
        "daemon",
        "set-password",
      ]),
    ).toEqual(["daemon", "set-password"]);
  });

  it("runs passthrough CLI through the programmatic entrypoint", async () => {
    const runCli = vi.fn(async () => 7);

    await expect(runPassthroughCli(["daemon", "set-password"], { runCli })).resolves.toBe(7);

    expect(runCli).toHaveBeenCalledWith(["daemon", "set-password"]);
  });
});
