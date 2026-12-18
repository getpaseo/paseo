import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

  it("keeps the enrolled key when two independent stores create the first key concurrently", async () => {
    const home = await makeTempHome();
    const filePath = path.join(home, "nested", CLIENT_KEYPAIR_FILENAME);
    const stores = Array.from({ length: 8 }, () => createFileDeviceKeyStore({ filePath }));

    const keys = await Promise.all(stores.map((store) => store.getOrCreateKeypair()));

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as { publicKeyB64: string };
    expect(new Set(keys.map((key) => key.publicKeyB64))).toEqual(new Set([persisted.publicKeyB64]));
    const reloaded = await createFileDeviceKeyStore({ filePath }).getOrCreateKeypair();
    expect(reloaded.publicKeyB64).toBe(persisted.publicKeyB64);
  });

  it.skipIf(process.platform === "win32")(
    "never changes an existing parent directory and makes only directories it creates private",
    async () => {
      const shared = await makeTempHome();
      await chmod(shared, 0o755);
      const filePath = path.join(shared, "created-a", "created-b", CLIENT_KEYPAIR_FILENAME);

      await createFileDeviceKeyStore({ filePath }).getOrCreateKeypair();

      expect((await stat(shared)).mode & 0o777).toBe(0o755);
      expect((await stat(path.join(shared, "created-a"))).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(shared, "created-a", "created-b"))).mode & 0o777).toBe(0o700);
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a pre-existing parent directory permissions alone when the key file is missing",
    async () => {
      const existing = await makeTempHome();
      await mkdir(path.join(existing, "keys"), { mode: 0o750 });
      await chmod(path.join(existing, "keys"), 0o750);

      await createFileDeviceKeyStore({
        filePath: path.join(existing, "keys", CLIENT_KEYPAIR_FILENAME),
      }).getOrCreateKeypair();

      expect((await stat(path.join(existing, "keys"))).mode & 0o777).toBe(0o750);
    },
  );
});
