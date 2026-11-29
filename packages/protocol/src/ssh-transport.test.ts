import { describe, expect, it } from "vitest";
import {
  buildSshConnectionLink,
  buildSshTunnelArgs,
  isSshConnectionLink,
  parseSshConnectionLink,
  parseSshTransportUri,
  validateSshHost,
  validateSshIdentityFile,
  type SshConnectionLink,
} from "./ssh-transport.js";

describe("SSH transport", () => {
  it("parses SSH targets with Paseo's default daemon port", () => {
    expect(parseSshTransportUri("ssh://deploy@example.com:2222")).toEqual({
      host: "deploy@example.com",
      sshPort: 2222,
      daemonPort: 6767,
    });
  });

  it("accepts an explicit remote daemon port", () => {
    expect(parseSshTransportUri("ssh://build-box?daemonPort=7777")).toEqual({
      host: "build-box",
      daemonPort: 7777,
    });
  });

  it("passes IPv6 hosts to OpenSSH without URI brackets", () => {
    expect(parseSshTransportUri("ssh://deploy@[2001:db8::1]:2222")).toEqual({
      host: "deploy@2001:db8::1",
      sshPort: 2222,
      daemonPort: 6767,
    });
  });

  it.each([
    "http://build-box",
    "ssh://build-box/path",
    "ssh://build-box?unknown=true",
    "ssh://build-box?daemonPort=0",
    "ssh://user:secret@build-box",
  ])("rejects invalid target %s", (target) => {
    expect(() => parseSshTransportUri(target)).toThrow();
  });

  it("builds a non-interactive stdio tunnel and preserves SSH config", () => {
    expect(
      buildSshTunnelArgs({
        host: "deploy@build-box",
        sshPort: 2222,
        daemonPort: 7777,
      }),
    ).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-p",
      "2222",
      "-W",
      "127.0.0.1:7777",
      "deploy@build-box",
    ]);
  });

  it.each(["", "-oProxyCommand=bad", "bad host"])("rejects unsafe SSH host %j", (host) => {
    expect(() => validateSshHost(host)).toThrow();
  });
});

const HOST_KEY = {
  type: "ssh-ed25519",
  base64: "AAAAC3NzaC1lZDI1NTE5AAAAIOnew+/key/With/PlusAndSlash00000000000000",
} as const;

describe("SSH connection links", () => {
  it("round-trips a link with a password and a login key", () => {
    const link: SshConnectionLink = {
      target: { host: "deploy@build.example.com", sshPort: 2222, daemonPort: 7777 },
      hostKey: HOST_KEY,
      password: "p&ss w=rd+/?#",
      privateKey: { type: "ssh-ed25519", seed: "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA" },
    };
    const url = buildSshConnectionLink(link);

    expect(url.startsWith("https://app.paseo.sh/#ssh=ssh%3A%2F%2F")).toBe(true);
    expect(isSshConnectionLink(url)).toBe(true);
    expect(parseSshConnectionLink(url)).toEqual(link);
  });

  it("keeps the defaults out of the link and reads them back", () => {
    const link: SshConnectionLink = {
      target: { host: "first.last@::1", daemonPort: 6767 },
      hostKey: HOST_KEY,
    };
    const url = buildSshConnectionLink(link, "https://paseo.example.com/");

    expect(url).not.toContain("daemonPort");
    expect(url.startsWith("https://paseo.example.com/#ssh=")).toBe(true);
    expect(parseSshConnectionLink(url)).toEqual(link);
  });

  it("refuses links without a user name, a host key, or with unknown options", () => {
    const link = (uri: string) => `https://app.paseo.sh/#ssh=${encodeURIComponent(uri)}`;
    const hostKey = encodeURIComponent(`${HOST_KEY.type} ${HOST_KEY.base64}`);

    expect(() =>
      parseSshConnectionLink(link(`ssh://build.example.com?hostKey=${hostKey}`)),
    ).toThrow("requires a user name");
    expect(() => parseSshConnectionLink(link("ssh://deploy@build.example.com"))).toThrow(
      "requires the host key",
    );
    expect(() =>
      parseSshConnectionLink(link(`ssh://deploy@build.example.com?hostKey=${hostKey}&agent=1`)),
    ).toThrow("Unsupported SSH link option: agent");
    expect(() =>
      parseSshConnectionLink(link("ssh://deploy@build.example.com?hostKey=ssh-dss%20AAAA")),
    ).toThrow("invalid host key");
    expect(() =>
      parseSshConnectionLink(
        link(`ssh://deploy@build.example.com?hostKey=${hostKey}&key=ssh-rsa:abc`),
      ),
    ).toThrow("invalid login key");
  });
});

describe("SSH key files", () => {
  it("reads a key file option and passes only that key to OpenSSH", () => {
    const target = parseSshTransportUri(
      `ssh://deploy@build.example.com?daemonPort=7777&identityFile=${encodeURIComponent("~/.ssh/paseo key")}`,
    );

    expect(target).toEqual({
      host: "deploy@build.example.com",
      daemonPort: 7777,
      identityFile: "~/.ssh/paseo key",
    });
    expect(buildSshTunnelArgs(target).slice(-7)).toEqual([
      "-o",
      "IdentitiesOnly=yes",
      "-i",
      "~/.ssh/paseo key",
      "-W",
      "127.0.0.1:7777",
      "deploy@build.example.com",
    ]);
  });

  it("accepts absolute, home and Windows drive paths, and nothing relative", () => {
    for (const path of ["/home/deploy/.ssh/key", "~/.ssh/key", "C:\\Users\\me\\.ssh\\key"]) {
      expect(validateSshIdentityFile(path)).toBe(path);
    }
    for (const path of ["", "key", "./key", "-oProxyCommand=x", "~other/key", "/tmp/a\nb"]) {
      expect(() => validateSshIdentityFile(path)).toThrow();
    }
    expect(() => parseSshTransportUri("ssh://host?identityFile=%2Fa&identityFile=%2Fb")).toThrow(
      "identityFile may only be specified once",
    );
  });

  it("keeps key files out of connection links", () => {
    const hostKey = encodeURIComponent("ssh-ed25519 AAAA");
    const uri = `ssh://deploy@build.example.com?hostKey=${hostKey}&identityFile=%2Fk`;

    expect(() =>
      parseSshConnectionLink(`https://app.paseo.sh/#ssh=${encodeURIComponent(uri)}`),
    ).toThrow("Unsupported SSH link option: identityFile");
  });
});
