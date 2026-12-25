import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  generateDeviceKeypair,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
} from "../device-auth.js";
import { CLIENT_KEYPAIR_FILENAME, createFileDeviceKeyStore } from "./device-key-store.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

/** A process that creates the key file named on each input line, at the time given with it. */
const KEY_WRITER = `
  import { createInterface } from "node:readline";
  import { createFileDeviceKeyStore } from ${JSON.stringify(
    new URL("./device-key-store.ts", import.meta.url).href,
  )};
  console.log("ready");
  for await (const line of createInterface({ input: process.stdin })) {
    const { filePath, startAt } = JSON.parse(line);
    while (Date.now() < startAt);
    console.log((await createFileDeviceKeyStore({ filePath }).getOrCreateKeypair()).publicKeyB64);
  }
`;

async function startKeyWriter() {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", KEY_WRITER],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function nextLine(): Promise<string> {
    const { value, done } = await lines.next();
    if (done) throw new Error("The key writer exited");
    return value;
  }
  await nextLine();
  return {
    create(filePath: string, startAt: number): Promise<string> {
      child.stdin.write(`${JSON.stringify({ filePath, startAt })}\n`);
      return nextLine();
    },
    stop: () => child.kill(),
  };
}

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-device-key-"));
  dirs.push(dir);
  return dir;
}

describe("createFileDeviceKeyStore with a key file", () => {
  it("creates the file with 0600 permissions and reloads the identical keypair", async () => {
    const home = await makeTempHome();
    const filePath = path.join(home, CLIENT_KEYPAIR_FILENAME);
    const storeA = createFileDeviceKeyStore({ filePath });
    const first = await storeA.getOrCreateKeypair();

    expect(first.alg).toBe("ed25519");
    expect(first.privateKeyBytes).toBeInstanceOf(Uint8Array);
    expect(first.privateKeyBytes).toHaveLength(32);
    expect(first.publicKeyB64).toMatch(/^[A-Za-z0-9+/]{43}=$/);

    const fileStats = await stat(filePath);
    if (process.platform !== "win32") {
      expect(fileStats.mode & 0o777).toBe(0o600);
    }

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    expect(persisted.v).toBe(1);
    expect(persisted.alg).toBe("ed25519");
    expect(persisted.publicKeyB64).toBe(first.publicKeyB64);
    expect(typeof persisted.privateKeyB64).toBe("string");

    const storeB = createFileDeviceKeyStore({ filePath });
    const reloaded = await storeB.getOrCreateKeypair();
    expect(reloaded.alg).toBe("ed25519");
    expect(reloaded.publicKeyB64).toBe(first.publicKeyB64);
    expect(Array.from(reloaded.privateKeyBytes)).toEqual(Array.from(first.privateKeyBytes));
  });

  it("dedupes concurrent getOrCreateKeypair calls and recovers from corrupted keypair files", async () => {
    const home = await makeTempHome();
    const filePath = path.join(home, CLIENT_KEYPAIR_FILENAME);
    const store = createFileDeviceKeyStore({ filePath });
    const [a, b, c] = await Promise.all([
      store.getOrCreateKeypair(),
      store.getOrCreateKeypair(),
      store.getOrCreateKeypair(),
    ]);
    expect(a.publicKeyB64).toBe(b.publicKeyB64);
    expect(b.publicKeyB64).toBe(c.publicKeyB64);

    await writeFile(filePath, "{broken-json", "utf8");
    const freshStore = createFileDeviceKeyStore({ filePath });
    const regenerated = await freshStore.getOrCreateKeypair();
    expect(regenerated.publicKeyB64).not.toBe(a.publicKeyB64);
    expect(regenerated.privateKeyBytes).toHaveLength(32);
  });

  it("does not type a store with both inputs as per-daemon", async () => {
    const home = await makeTempHome();
    const config = { paseoHome: home, filePath: path.join(home, CLIENT_KEYPAIR_FILENAME) };

    const store = createFileDeviceKeyStore(config);

    expectTypeOf(store).toEqualTypeOf<DeviceKeyStore>();
    expect(store.perDaemon).toBeUndefined();
  });

  // One store finishes its file access before another starts, so only processes can race.
  it("gives processes that create the first key together the one that was saved", async () => {
    const home = await makeTempHome();
    const writers = await Promise.all(Array.from({ length: 4 }, startKeyWriter));
    try {
      for (let round = 0; round < 20; round += 1) {
        const filePath = path.join(home, `round-${round}`, CLIENT_KEYPAIR_FILENAME);
        const startAt = Date.now() + 10;

        const offered = await Promise.all(
          writers.map((writer) => writer.create(filePath, startAt)),
        );

        const saved = await createFileDeviceKeyStore({ filePath }).getOrCreateKeypair();
        expect(new Set(offered)).toEqual(new Set([saved.publicKeyB64]));
      }
    } finally {
      for (const writer of writers) writer.stop();
    }
  }, 60_000);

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

describe("createFileDeviceKeyStore with a client home", () => {
  /** The layout on disk: daemons refuse to serve `client-keypair.json.*` to their clients. */
  function hostKeyFile(home: string, serverId: string): string {
    const name = `${createHash("sha256").update(serverId).digest("hex")}.json`;
    return path.join(home, `${CLIENT_KEYPAIR_FILENAME}.hosts`, name);
  }

  async function writeSharedKey(home: string) {
    const keypair = generateDeviceKeypair();
    const file = path.join(home, CLIENT_KEYPAIR_FILENAME);
    const contents = serializeDeviceKeypairJson(keypair);
    await writeFile(file, contents, "utf8");
    return { keypair, file, contents };
  }

  /** Signs in to a host the way the client does: take a key, save it once admitted. */
  async function admit(home: string, serverId: string): Promise<DeviceKeypair> {
    const store = createFileDeviceKeyStore({ paseoHome: home });
    const keypair = await store.getOrCreateKeypair(serverId);
    await store.perDaemon.saveKeypair(serverId, keypair);
    return keypair;
  }

  async function savedPublicKey(home: string, serverId: string): Promise<string | undefined> {
    const store = createFileDeviceKeyStore({ paseoHome: home });
    return (await store.perDaemon.getKeypair(serverId))?.publicKeyB64;
  }

  it("writes a host's key only once admitted, and has it on disk when saveKeypair returns", async () => {
    const home = await makeTempHome();
    const store = createFileDeviceKeyStore({ paseoHome: home });
    const keypair = await store.getOrCreateKeypair("srv_a");
    expect(await readdir(home)).toEqual([]);

    const saved = store.perDaemon.saveKeypair("srv_a", keypair);
    // A command may exit the process without awaiting the save.
    expect(existsSync(hostKeyFile(home, "srv_a"))).toBe(true);
    await saved;

    const reloaded = createFileDeviceKeyStore({ paseoHome: home });
    expect((await reloaded.getOrCreateKeypair("srv_a")).privateKeyBytes).toEqual(
      keypair.privateKeyBytes,
    );
    expect(await readdir(path.dirname(hostKeyFile(home, "srv_a")))).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "keeps key files and their directory private",
    async () => {
      const home = await makeTempHome();
      await admit(home, "srv_a");
      const file = hostKeyFile(home, "srv_a");

      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    },
  );

  it("keeps one key per host, shared by concurrent callers", async () => {
    const home = await makeTempHome();
    const store = createFileDeviceKeyStore({ paseoHome: home });

    const [first, second, other] = await Promise.all([
      store.getOrCreateKeypair("srv_a"),
      store.getOrCreateKeypair("srv_a"),
      store.getOrCreateKeypair("srv_b"),
    ]);

    expect(second.publicKeyB64).toBe(first.publicKeyB64);
    expect(other.publicKeyB64).not.toBe(first.publicKeyB64);
    await store.perDaemon.saveKeypair("srv_a", first);
    expect(await savedPublicKey(home, "srv_b")).toBeUndefined();
  });

  it("never offers one unknown daemon the key made for another", async () => {
    const home = await makeTempHome();
    const store = createFileDeviceKeyStore({ paseoHome: home });

    const first = await store.getOrCreateKeypair();
    const second = await store.getOrCreateKeypair();

    expect(second.publicKeyB64).not.toBe(first.publicKeyB64);
  });

  it.each(["../../escape", "/etc/passwd", "..\\..\\escape", "..", "srv_".repeat(200)])(
    "keeps the key for serverId %j inside the key directory",
    async (serverId) => {
      const home = await makeTempHome();
      const keypair = await admit(home, serverId);

      expect(await readdir(home)).toEqual([`${CLIENT_KEYPAIR_FILENAME}.hosts`]);
      expect(await readdir(path.join(home, `${CLIENT_KEYPAIR_FILENAME}.hosts`))).toEqual([
        path.basename(hostKeyFile(home, serverId)),
      ]);
      expect(await savedPublicKey(home, serverId)).toBe(keypair.publicKeyB64);
    },
  );

  it("offers the shared key to a host without its own, and leaves the shared file alone", async () => {
    const home = await makeTempHome();
    const shared = await writeSharedKey(home);

    // The client offers a key before it knows the serverId, and again after.
    const unknownHost = createFileDeviceKeyStore({ paseoHome: home });
    const offered = await unknownHost.getOrCreateKeypair();
    expect(offered.publicKeyB64).toBe(shared.keypair.publicKeyB64);
    expect(await unknownHost.perDaemon.getKeypair("srv_a")).toBeNull();
    await unknownHost.perDaemon.saveKeypair("srv_a", offered);
    await admit(home, "srv_b");

    expect(await savedPublicKey(home, "srv_a")).toBe(shared.keypair.publicKeyB64);
    expect(await savedPublicKey(home, "srv_b")).toBe(shared.keypair.publicKeyB64);
    expect(await readFile(shared.file, "utf8")).toBe(shared.contents);
  });

  it("replaces a host's key on enrollment, and then prefers it to the shared key", async () => {
    const home = await makeTempHome();
    const shared = await writeSharedKey(home);
    await admit(home, "srv_a");
    const store = createFileDeviceKeyStore({ paseoHome: home });
    const enrolled = store.perDaemon.createKeypair();

    await store.perDaemon.saveKeypair("srv_a", enrolled);

    const next = await createFileDeviceKeyStore({ paseoHome: home }).getOrCreateKeypair("srv_a");
    expect(next.publicKeyB64).toBe(enrolled.publicKeyB64);
    expect(await readFile(shared.file, "utf8")).toBe(shared.contents);
  });

  it("does not let a late admission replace the key a host already has", async () => {
    const home = await makeTempHome();
    const slower = createFileDeviceKeyStore({ paseoHome: home });
    const late = await slower.getOrCreateKeypair("srv_a");
    const winner = await admit(home, "srv_a");

    await slower.perDaemon.saveKeypair("srv_a", late);

    expect(await savedPublicKey(home, "srv_a")).toBe(winner.publicKeyB64);
  });

  it("does not write back a saved key that was removed while signing in", async () => {
    const home = await makeTempHome();
    await admit(home, "srv_a");
    const store = createFileDeviceKeyStore({ paseoHome: home });
    const inFlight = await store.getOrCreateKeypair("srv_a");
    await rm(hostKeyFile(home, "srv_a"));

    await store.perDaemon.saveKeypair("srv_a", inFlight);

    expect(await savedPublicKey(home, "srv_a")).toBeUndefined();
  });

  it("treats a corrupted key file as no key, and replaces it on admission", async () => {
    const home = await makeTempHome();
    await admit(home, "srv_a");
    await writeFile(hostKeyFile(home, "srv_a"), "{broken-json", "utf8");
    expect(await savedPublicKey(home, "srv_a")).toBeUndefined();

    const replacement = await admit(home, "srv_a");

    expect(await savedPublicKey(home, "srv_a")).toBe(replacement.publicKeyB64);
  });
});
