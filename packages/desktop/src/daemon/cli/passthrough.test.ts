import { tmpdir } from "node:os";
import { classifyInvocation } from "@getpaseo/cli/dist/classify.js";
import { describe, expect, it, vi } from "vitest";
import { resolvePassthroughCliArgs, runPassthroughCli } from "./passthrough";

function passthroughArgsFor(argv: string[], forceCli = false): string[] | null {
  return resolvePassthroughCliArgs({
    launch: classifyInvocation({ argv, cwd: process.cwd() }),
    forceCli,
  });
}

describe("passthrough CLI", () => {
  it.each([
    ["no arguments", []],
    ["the macOS process serial number", ["-psn_0_12345"]],
    ["the Linux wrapper's --no-sandbox", ["--no-sandbox"]],
    ["Chromium GPU flags", ["--disable-gpu", "--ozone-platform=wayland"]],
    ["remote debugging", ["--remote-debugging-port=9233"]],
  ])("starts the GUI for %s", (_label, argv) => {
    expect(passthroughArgsFor(argv)).toBeNull();
  });

  it.each([
    [["--version"], ["--version"]],
    [
      ["daemon", "set-password"],
      ["daemon", "set-password"],
    ],
    [
      ["--no-sandbox", "--class=paseo-desktop", "daemon", "status"],
      ["daemon", "status"],
    ],
    [
      ["--no-sandbox", "run", "--", "--disable-gpu"],
      ["run", "--", "--disable-gpu"],
    ],
    [
      ["run", "--", "--disable-gpu"],
      ["run", "--", "--disable-gpu"],
    ],
  ])("hands %j to the CLI", (argv, expected) => {
    expect(passthroughArgsFor(argv)).toEqual(expected);
  });

  it("forces CLI mode for shim launches even without args", () => {
    expect(passthroughArgsFor([], true)).toEqual([]);
  });

  it.each([
    ["a project folder", ["--open-project", tmpdir()]],
    ["a paseo:// link", ["paseo://settings/general"]],
  ])("leaves %s to the GUI", (_label, argv) => {
    expect(passthroughArgsFor(argv)).toBeNull();
  });

  it("runs passthrough CLI through the programmatic entrypoint", async () => {
    const runCli = vi.fn(async () => 7);

    await expect(runPassthroughCli(["daemon", "set-password"], { runCli })).resolves.toBe(7);

    expect(runCli).toHaveBeenCalledWith(["daemon", "set-password"]);
  });
});
