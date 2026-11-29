import { HOST_KEYS } from "@workeryard/undershell";
import { describe, expect, it } from "vitest";
import { ed25519SshKey } from "./ed25519-key";
import type { KnownHostsStore } from "./known-hosts";
import {
  openSshTunnel,
  parseSshDestination,
  preferTrustedHostKey,
  SshHostKeyNotTrustedError,
  SshUsernameRequiredError,
} from "./tunnel";

describe("SSH destinations", () => {
  it("splits the user name from the host at the last @", () => {
    expect(parseSshDestination("deploy@build.example.com", 2222)).toEqual({
      username: "deploy",
      hostname: "build.example.com",
      port: 2222,
    });
    expect(parseSshDestination("first.last@corp.example@::1", undefined)).toEqual({
      username: "first.last@corp.example",
      hostname: "::1",
      port: 22,
    });
  });

  it("asks for a user name, since there is no ssh config to supply one", () => {
    expect(() => parseSshDestination("build.example.com", undefined)).toThrow(
      SshUsernameRequiredError,
    );
    expect(() => parseSshDestination("deploy@", undefined)).toThrow(SshUsernameRequiredError);
  });
});

describe("host key preference", () => {
  it("asks first for the kind of key that was trusted", () => {
    const rsa = { algorithm: "ssh-rsa", fingerprint: "x", publicKey: "ssh-rsa x" };
    const ecdsa = { algorithm: "ecdsa-sha2-nistp256", fingerprint: "x", publicKey: "x" };

    expect(preferTrustedHostKey(HOST_KEYS, rsa).slice(0, 2)).toEqual([
      "rsa-sha2-512",
      "rsa-sha2-256",
    ]);
    expect(preferTrustedHostKey(HOST_KEYS, ecdsa)[0]).toBe("ecdsa-sha2-nistp256");
    expect([...preferTrustedHostKey(HOST_KEYS, ecdsa)].sort()).toEqual([...HOST_KEYS].sort());
  });
});

describe("opening a tunnel", () => {
  it("refuses a host whose key was never trusted, before connecting to it", async () => {
    const connections: string[] = [];
    const emptyKnownHosts: KnownHostsStore = { read: async () => null, write: async () => {} };

    const tunnel = openSshTunnel(
      { username: "deploy", hostname: "build.example.com", port: 22 },
      6767,
      {
        loadUndershell: () => import("@workeryard/undershell"),
        connectSocket: async (hostname) => {
          connections.push(hostname);
          throw new Error("not expected to connect");
        },
        loadDeviceKey: async () => ed25519SshKey(new Uint8Array(32).fill(7)),
        loadPairingKey: async () => null,
        knownHosts: emptyKnownHosts,
      },
    );

    await expect(tunnel).rejects.toBeInstanceOf(SshHostKeyNotTrustedError);
    expect(connections).toEqual([]);
  });
});
