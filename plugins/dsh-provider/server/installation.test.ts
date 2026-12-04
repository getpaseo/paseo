import { describe, expect, it } from "vitest";
import { createDshInstallation } from "./installation.js";

const signal = new AbortController().signal;

describe("DeepSeek Harness installation", () => {
  it("reports a missing executable without invoking the command", async () => {
    const launch = { command: "missing-dsh", args: ["--profile", "acp"], env: {}, resolved: false };
    await expect(createDshInstallation().inspect!({ launch, signal })).resolves.toEqual({
      status: "not_installed",
    });
  });

  it.each([
    ["dsh 0.2.2-rc.5", { status: "installed", version: "0.2.2-rc.5" }],
    ["development build\nsecond line", { status: "installed", version: "development build" }],
    ["", { status: "installed" }],
  ])("probes the wrapped CLI without its ACP profile, then reads %j", async (banner, expected) => {
    const script =
      "if (process.argv.slice(1).join(' ') !== '--version') process.exit(1); console.log(process.env.BANNER)";
    const launch = {
      command: process.execPath,
      args: ["-e", script, "--", "--profile", "acp", "--patch", "local.yml"],
      env: { BANNER: banner },
      resolved: true,
    };
    await expect(createDshInstallation().inspect!({ launch, signal })).resolves.toEqual(expected);
  });
});
