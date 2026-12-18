import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLIENT_KEYPAIR_FILENAME, createFileDeviceKeyStore } from "./device-key-store.js";

describe("createFileDeviceKeyStore", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeTempHome(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-device-key-"));
    dirs.push(dir);
    return dir;
  }

  it("creates $PASEO_HOME/client-keypair.json with 0600 permissions and reloads the identical keypair", async () => {
    const home = await makeTempHome();
    const storeA = createFileDeviceKeyStore({ paseoHome: home });
    const first = await storeA.getOrCreateKeypair();

    expect(first.alg).toBe("ed25519");
    expect(first.privateKeyBytes).toBeInstanceOf(Uint8Array);
    expect(first.privateKeyBytes).toHaveLength(32);
    expect(first.publicKeyB64).toMatch(/^[A-Za-z0-9+/]{43}=$/);

    const filePath = path.join(home, CLIENT_KEYPAIR_FILENAME);
    const fileStats = await stat(filePath);
    if (process.platform !== "win32") {
      expect(fileStats.mode & 0o777).toBe(0o600);
    }

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    expect(persisted.v).toBe(1);
    expect(persisted.alg).toBe("ed25519");
    expect(persisted.publicKeyB64).toBe(first.publicKeyB64);
    expect(typeof persisted.privateKeyB64).toBe("string");

    const storeB = createFileDeviceKeyStore({ paseoHome: home });
    const reloaded = await storeB.getOrCreateKeypair();
    expect(reloaded.alg).toBe("ed25519");
    expect(reloaded.publicKeyB64).toBe(first.publicKeyB64);
    expect(Array.from(reloaded.privateKeyBytes)).toEqual(Array.from(first.privateKeyBytes));
  });

  it("dedupes concurrent getOrCreateKeypair calls and recovers from corrupted keypair files", async () => {
    const home = await makeTempHome();
    const store = createFileDeviceKeyStore({ paseoHome: home });
    const [a, b, c] = await Promise.all([
      store.getOrCreateKeypair(),
      store.getOrCreateKeypair(),
      store.getOrCreateKeypair(),
    ]);
    expect(a.publicKeyB64).toBe(b.publicKeyB64);
    expect(b.publicKeyB64).toBe(c.publicKeyB64);

    const filePath = path.join(home, CLIENT_KEYPAIR_FILENAME);
    await writeFile(filePath, "{broken-json", "utf8");
    const freshStore = createFileDeviceKeyStore({ paseoHome: home });
    const regenerated = await freshStore.getOrCreateKeypair();
    expect(regenerated.publicKeyB64).not.toBe(a.publicKeyB64);
    expect(regenerated.privateKeyBytes).toHaveLength(32);
  });
});
