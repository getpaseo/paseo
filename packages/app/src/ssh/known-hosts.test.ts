import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  checkHostKey,
  knownHostName,
  trustedHostKeyFromPublicKey,
  trustHostKey,
  type KnownHostsStore,
  type TrustedHostKey,
} from "./known-hosts";

function createMemoryKnownHosts(): KnownHostsStore {
  let stored: string | null = null;
  return {
    read: async () => stored,
    write: async (value) => {
      stored = value;
    },
  };
}

const ED25519: TrustedHostKey = {
  algorithm: "ssh-ed25519",
  fingerprint: "d7Te2DHmvBNSWJNBWik2KbDTjmWtYHe2bvXTMM9lVg4",
  publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOnew",
};
const ROTATED: TrustedHostKey = {
  ...ED25519,
  fingerprint: "Zk3p9Q1rotatedKeyFingerprint0000000000000000",
};

describe("known hosts", () => {
  it("names a host by its lowercased name and port, as OpenSSH does", () => {
    expect(knownHostName("Build.Example.com", 2222)).toBe("[build.example.com]:2222");
  });

  it("knows nothing at first, then the trusted key, and calls a different key changed", async () => {
    const store = createMemoryKnownHosts();
    const name = knownHostName("build.example.com", 22);

    expect(await checkHostKey(store, name, ED25519)).toEqual({ kind: "unknown" });
    await trustHostKey(store, name, ED25519);
    expect(await checkHostKey(store, name, ED25519)).toEqual({ kind: "trusted" });
    expect(await checkHostKey(store, name, ROTATED)).toEqual({ kind: "changed", trusted: ED25519 });
  });

  it("replaces the trusted key of one host and leaves the others", async () => {
    const store = createMemoryKnownHosts();
    const first = knownHostName("one.example.com", 22);
    const second = knownHostName("two.example.com", 22);
    await trustHostKey(store, first, ED25519);
    await trustHostKey(store, second, ED25519);

    await trustHostKey(store, first, ROTATED);
    expect(await checkHostKey(store, first, ROTATED)).toEqual({ kind: "trusted" });
    expect(await checkHostKey(store, second, ED25519)).toEqual({ kind: "trusted" });
  });

  it("trusts a host key from a link under the fingerprint ssh-keygen shows for it", () => {
    const base64 = "AAAAC3NzaC1lZDI1NTE5AAAAIKjGy0mQ7RZbm2hLQK4DkYJfBd9uX4j0B0pE9yG2hW3t";
    const expected = createHash("sha256").update(Buffer.from(base64, "base64")).digest("base64");

    expect(trustedHostKeyFromPublicKey({ type: "ssh-ed25519", base64 })).toEqual({
      algorithm: "ssh-ed25519",
      fingerprint: expected.replace(/=+$/, ""),
      publicKey: `ssh-ed25519 ${base64}`,
    });
  });
});
