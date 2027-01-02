import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { loadOrCreateDaemonSigningKeypair } from "./daemon-signing-keypair.js";

const homes: string[] = [];

async function createHome(): Promise<{ home: string; file: string }> {
  const home = await createTempDir("paseo-signing-key-", { cleanup: "manual" });
  homes.push(home);
  return { home, file: path.join(home, "daemon-signing-keypair.json") };
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => removeTempDir(home)));
});

describe("loadOrCreateDaemonSigningKeypair", () => {
  test("keeps one key for the life of the home", async () => {
    const { home } = await createHome();

    const created = await loadOrCreateDaemonSigningKeypair(home);

    expect(await loadOrCreateDaemonSigningKeypair(home)).toEqual(created);
  });

  test("gives each home its own key", async () => {
    const [first, second] = [await createHome(), await createHome()];

    const firstKey = await loadOrCreateDaemonSigningKeypair(first.home);
    const secondKey = await loadOrCreateDaemonSigningKeypair(second.home);

    expect(firstKey.publicKeyB64).not.toBe(secondKey.publicKeyB64);
  });

  test("replaces a file that holds no valid key", async () => {
    const { home, file } = await createHome();
    writeFileSync(file, "{}");

    const replaced = await loadOrCreateDaemonSigningKeypair(home);

    expect(await loadOrCreateDaemonSigningKeypair(home)).toEqual(replaced);
  });

  test("does not replace a key it cannot read", async () => {
    const { home, file } = await createHome();
    mkdirSync(file);

    await expect(loadOrCreateDaemonSigningKeypair(home)).rejects.toThrow("EISDIR");
  });

  test.skipIf(process.platform === "win32")("keeps the file private", async () => {
    const { home, file } = await createHome();

    await loadOrCreateDaemonSigningKeypair(home);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    chmodSync(file, 0o644);
    const before = readFileSync(file, "utf8");
    await loadOrCreateDaemonSigningKeypair(home);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
