import { sha256 } from "@noble/hashes/sha2.js";
import type { SshPublicKey } from "@getpaseo/protocol/ssh-transport";
import { z } from "zod";
import { fromBase64, toBase64 } from "./base64";

/** Where trusted host keys are kept. They are public, so ordinary app storage will do. */
export interface KnownHostsStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
}

const TrustedHostKeySchema = z.object({
  /** The key's type, as its blob names it: ssh-ed25519, ecdsa-sha2-nistp256, ssh-rsa. */
  algorithm: z.string(),
  /** Base64 SHA-256 of the key, as `ssh-keygen -lf` prints it, without the "SHA256:". */
  fingerprint: z.string(),
  /** `type base64`, as a known_hosts line holds it. */
  publicKey: z.string(),
});
const KnownHostsSchema = z.record(z.string(), TrustedHostKeySchema);

export type TrustedHostKey = z.infer<typeof TrustedHostKeySchema>;

export type HostKeyStatus =
  | { kind: "trusted" }
  | { kind: "unknown" }
  | { kind: "changed"; trusted: TrustedHostKey };

/** A host key a connection link vouches for, as the known-hosts entry it becomes. */
export function trustedHostKeyFromPublicKey(key: SshPublicKey): TrustedHostKey {
  return {
    algorithm: key.type,
    fingerprint: toBase64(sha256(fromBase64(key.base64))).replace(/=+$/, ""),
    publicKey: `${key.type} ${key.base64}`,
  };
}

/** The known-hosts entry of a host, as OpenSSH names one on a port other than 22. */
export function knownHostName(hostname: string, port: number): string {
  return `[${hostname.toLowerCase()}]:${port}`;
}

async function readAll(store: KnownHostsStore): Promise<Record<string, TrustedHostKey>> {
  const stored = await store.read();
  if (stored === null) return {};
  return KnownHostsSchema.parse(JSON.parse(stored));
}

export async function findTrustedHostKey(
  store: KnownHostsStore,
  name: string,
): Promise<TrustedHostKey | null> {
  return (await readAll(store))[name] ?? null;
}

export async function checkHostKey(
  store: KnownHostsStore,
  name: string,
  key: TrustedHostKey,
): Promise<HostKeyStatus> {
  const trusted = await findTrustedHostKey(store, name);
  if (trusted === null) return { kind: "unknown" };
  if (trusted.fingerprint === key.fingerprint) return { kind: "trusted" };
  return { kind: "changed", trusted };
}

/** Trusts `key` for `name`, replacing whatever key was trusted for it before. */
export async function trustHostKey(
  store: KnownHostsStore,
  name: string,
  key: TrustedHostKey,
): Promise<void> {
  const all = await readAll(store);
  const entry = {
    algorithm: key.algorithm,
    fingerprint: key.fingerprint,
    publicKey: key.publicKey,
  };
  await store.write(JSON.stringify({ ...all, [name]: entry }));
}
