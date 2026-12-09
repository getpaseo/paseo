import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { CredentialStore } from "./credential-store.js";

describe("CredentialStore", () => {
  let directory: string;
  let file: string;
  let nowMs: number;
  const now = () => new Date(nowMs);

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "paseo-credentials-"));
    file = path.join(directory, "external-mcp", "credentials.json");
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function issue(store: CredentialStore, expiresAt: string | null = null) {
    return store.issue({
      label: "App",
      authKind: "token",
      permissions: ["daemon.read", "daemon.read", "workspace.read"],
      expiresAt,
      redirectHost: null,
    });
  }

  test("every issued token authenticates, including secrets that contain underscores", async () => {
    const store = new CredentialStore(file, now);
    for (let index = 0; index < 50; index += 1) {
      const { credential, token } = await issue(store);
      expect(store.authenticate(token)?.id).toBe(credential.id);
    }
  });

  test("a revoke that cannot be saved keeps the credential, so a retry removes it for good", async () => {
    const store = new CredentialStore(file, now);
    const { credential, token } = await issue(store);
    await store.flush();
    // Put a non-empty directory where the file goes, so the save cannot replace it.
    await rm(file);
    await mkdir(path.join(file, "blocker"), { recursive: true });
    await writeFile(path.join(file, "blocker", "keep"), "");

    await expect(store.revoke(credential.id)).rejects.toThrow();
    expect(store.list().map((entry) => entry.id)).toEqual([credential.id]);

    await rm(file, { recursive: true });
    expect(await store.revoke(credential.id)).toBe(true);
    const reloaded = new CredentialStore(file, now);
    await reloaded.load();
    expect(reloaded.authenticate(token)).toBeNull();
  });

  test("keeps only hashes in a private file and survives a reload", async () => {
    const store = new CredentialStore(file, now);
    const { credential, token } = await issue(store);
    expect(credential.permissions).toEqual(["daemon.read", "workspace.read"]);
    await store.flush();
    // Windows has no POSIX file modes.
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(file, "utf8")).not.toContain(token.slice(-43));

    const reloaded = new CredentialStore(file, now);
    await reloaded.load();
    expect(reloaded.authenticate(token)).toMatchObject({ id: credential.id, label: "App" });
  });

  test("rejects tampered, revoked and expired tokens", async () => {
    const store = new CredentialStore(file, now);
    const { credential, token } = await issue(store);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(store.authenticate(tampered)).toBeNull();
    expect(store.authenticate(`${token}x`)).toBeNull();
    expect(store.authenticate("Bearer nonsense")).toBeNull();

    expect(await store.revoke(credential.id)).toBe(true);
    expect(store.authenticate(token)).toBeNull();
    expect(await store.revoke(credential.id)).toBe(false);

    const expiring = await issue(store, new Date(nowMs + 1_000).toISOString());
    expect(store.authenticate(expiring.token)).not.toBeNull();
    nowMs += 1_000;
    expect(store.authenticate(expiring.token)).toBeNull();
  });

  test("records last use", async () => {
    const store = new CredentialStore(file, now);
    const { token } = await issue(store);
    expect(store.list()[0]!.lastUsedAt).toBeNull();
    nowMs += 5_000;
    store.authenticate(token);
    expect(store.list()[0]!.lastUsedAt).toBe(new Date(nowMs).toISOString());
  });
});
