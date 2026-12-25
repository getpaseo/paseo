import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  connectButtonRows,
  DOWNLOAD_URL,
  INSTALL_METHODS,
  installSteps,
  type InstallMethod,
} from "./model";

function copiedText(method: InstallMethod, context = { canScan: false, onPhone: false }) {
  return installSteps(method, context).flatMap(({ detail }) =>
    detail?.kind === "copy" ? [detail.copies ?? detail.text] : [],
  );
}

/** Runs a command in an empty folder, with a `docker` that prints the arguments it was given. */
function runWithFakeDocker(command: string) {
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-install-command-"));
  try {
    const script = `docker() { printf '%s\\n' "$@"; }\n${command}`;
    const { status, stdout } = spawnSync("sh", ["-c", script], { cwd, encoding: "utf8" });
    return { status, args: stdout.split("\n").filter(Boolean) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("connect buttons", () => {
  it("puts the scanner first and the other methods behind Connect manually", () => {
    expect(connectButtonRows({ scan: true, ssh: false })).toEqual([
      [{ action: "scan", variant: "default" }],
      [{ action: "manual", variant: "ghost" }],
    ]);
  });

  it("offers the pairing link beside a direct connection without a scanner", () => {
    expect(connectButtonRows({ scan: false, ssh: false })).toEqual([
      [
        { action: "link", variant: "default" },
        { action: "direct", variant: "secondary" },
      ],
    ]);
  });

  it("adds Remote SSH under the pairing link in the desktop app", () => {
    expect(connectButtonRows({ scan: false, ssh: true })).toEqual([
      [{ action: "link", variant: "default" }],
      [
        { action: "direct", variant: "secondary" },
        { action: "ssh", variant: "secondary" },
      ],
    ]);
  });
});

describe("install steps", () => {
  it("ends npm in the thing this app can pair with", () => {
    const last = (canScan: boolean, onPhone: boolean) =>
      installSteps("npm", { canScan, onPhone }).at(-1)?.textKey;
    expect(last(true, true)).toBe("onboarding.install.npm.getQrCode");
    expect(last(false, true)).toBe("onboarding.install.npm.getPairingLink");
    expect(last(false, false)).toBe("onboarding.install.npm.getPairingLink");
  });

  it("copies the npm commands as they are typed", () => {
    expect(copiedText("npm")).toEqual(["npm install -g @getpaseo/cli", "paseo"]);
  });

  it("starts no container until the user replaces the password", () => {
    const [docker] = copiedText("docker");

    const untouched = runWithFakeDocker(docker);
    expect(untouched.status).not.toBe(0);
    expect(untouched.args).toEqual([]);

    const filledIn = runWithFakeDocker(docker.replace("<your-password>", "correct-horse"));
    expect(filledIn.status).toBe(0);
    expect(filledIn.args).toContain("PASEO_PASSWORD=correct-horse");
    expect(filledIn.args.at(-1)).toBe("ghcr.io/getpaseo/paseo:latest");
  });

  it("downloads on a computer and gives a phone the address to open elsewhere", () => {
    const install = (canScan: boolean, onPhone: boolean) =>
      installSteps("desktop", { canScan, onPhone })[0].detail;
    const address = { kind: "copy", text: "paseo.sh/download", copies: DOWNLOAD_URL };
    expect(install(false, false)).toEqual({ kind: "download" });
    expect(install(true, true)).toEqual(address);
    expect(install(false, true)).toEqual(address);
  });

  it("changes only the pairing and download steps between apps", () => {
    for (const method of INSTALL_METHODS) {
      const web = installSteps(method, { canScan: false, onPhone: false });
      const phone = installSteps(method, { canScan: true, onPhone: true });
      expect(phone).toHaveLength(web.length);
    }
  });
});
