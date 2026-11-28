import { describe, expect, it } from "vitest";
import { DeviceSshKeyCorruptError, loadDeviceSshKey, type SecretStore } from "./device-key";

function createMemorySecretStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const store: SecretStore = {
    get: async (name) => values.get(name) ?? null,
    set: async (name, value) => {
      values.set(name, value);
    },
  };
  return { store, values };
}

/** Reads the `string`s of an SSH blob. */
function readStrings(blob: Uint8Array): Uint8Array<ArrayBuffer>[] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const out: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  while (offset < blob.length) {
    const length = view.getUint32(offset);
    out.push(blob.slice(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  return out;
}

describe("the device SSH key", () => {
  it("is made once and then read back", async () => {
    const { store, values } = createMemorySecretStore();
    const first = await loadDeviceSshKey(store);
    const second = await loadDeviceSshKey(store);

    expect(values.size).toBe(1);
    expect(second.authorizedKey).toBe(first.authorizedKey);
    expect(first.authorizedKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI\S+ paseo$/);
    expect(first.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it("signs as an ssh-ed25519 key whose signatures Web Crypto verifies", async () => {
    const { store } = createMemorySecretStore();
    const { privateKey } = await loadDeviceSshKey(store);
    const data = new TextEncoder().encode("session id and userauth request");

    const [blobType, publicKey] = readStrings(privateKey.publicKeyBlob);
    const [signatureType, signature] = readStrings(await privateKey.sign("ssh-ed25519", data));
    expect(new TextDecoder().decode(blobType)).toBe("ssh-ed25519");
    expect(new TextDecoder().decode(signatureType)).toBe("ssh-ed25519");

    const key = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, [
      "verify",
    ]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, signature, data)).toBe(true);
  });

  it("refuses a stored key it cannot read rather than replacing it", async () => {
    const { store } = createMemorySecretStore({ "paseo.ssh.device-key.ed25519": "c2hvcnQ=" });

    await expect(loadDeviceSshKey(store)).rejects.toBeInstanceOf(DeviceSshKeyCorruptError);
  });
});
