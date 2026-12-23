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
    const last = (canScan: boolean) =>
      installSteps("npm", { canScan, onPhone: canScan }).at(-1)?.textKey;
    expect(last(true)).toBe("onboarding.install.npm.getQrCode");
    expect(last(false)).toBe("onboarding.install.npm.getPairingLink");
  });

  it("copies commands a shell accepts as they are", () => {
    expect(copiedText("npm")).toEqual(["npm install -g @getpaseo/cli", "paseo"]);
    const [docker] = copiedText("docker");
    expect(docker.replaceAll("\\\n  ", "")).toBe(
      'docker run -d --name paseo -p 6767:6767 -e PASEO_PASSWORD=change-me -v "$PWD/paseo-home:/home/paseo" -v "$PWD:/workspace" ghcr.io/getpaseo/paseo:latest',
    );
  });

  it("downloads on a computer and gives a phone the address to open elsewhere", () => {
    const install = (onPhone: boolean) =>
      installSteps("desktop", { canScan: onPhone, onPhone })[0].detail;
    expect(install(false)).toEqual({ kind: "download" });
    expect(install(true)).toEqual({
      kind: "copy",
      text: "paseo.sh/download",
      copies: DOWNLOAD_URL,
    });
  });

  it("changes only the pairing and download steps between apps", () => {
    for (const method of INSTALL_METHODS) {
      const web = installSteps(method, { canScan: false, onPhone: false });
      const phone = installSteps(method, { canScan: true, onPhone: true });
      expect(phone).toHaveLength(web.length);
    }
  });
});
