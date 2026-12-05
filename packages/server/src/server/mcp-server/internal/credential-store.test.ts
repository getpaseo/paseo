import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { McpServerAuthKind } from "@getpaseo/protocol/messages";
import { CredentialStore } from "./credential-store.js";

describe("CredentialStore", () => {
  let directory: string;
  let file: string;
  let nowMs: number;
  const now = () => new Date(nowMs);
  const stores: CredentialStore[] = [];

  function makeStore(filePath = file): CredentialStore {
    const store = new CredentialStore(filePath, now);
    stores.push(store);
    return store;
  }

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "paseo-credentials-"));
    file = path.join(directory, "mcp-server", "credentials.json");
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  });

  afterEach(async () => {
    await Promise.all(stores.splice(0).map((store) => store.flush()));
    await rm(directory, { recursive: true, force: true });
  });

  function issue(
    store: CredentialStore,
    options: { authKind?: McpServerAuthKind; expiresAt?: string | null } = {},
  ) {
    return store.issue({
      label: "App",
      authKind: options.authKind ?? "token",
      permissions: ["daemon.read", "daemon.read", "workspace.read"],
      expiresAt: options.expiresAt ?? null,
      redirectHost: options.authKind === "oauth" ? "app.example" : null,
    });
  }

  test("every issued token authenticates, including secrets that contain underscores", async () => {
    const store = makeStore();
    for (let index = 0; index < 50; index += 1) {
      const { credential, token } = await issue(store);
      expect(store.authenticate(token)?.id).toBe(credential.id);
    }
  });

  test("keeps only hashes in a private file and survives a reload", async () => {
    const store = makeStore();
    const { credential, token } = await issue(store);
    expect(credential.permissions).toEqual(["daemon.read", "workspace.read"]);
    await store.flush();
    // Windows exposes inherited ACLs rather than POSIX mode bits.
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(file, "utf8")).not.toContain(token.slice(-43));

    const reloaded = makeStore();
    await reloaded.load();
    expect(reloaded.authenticate(token)).toMatchObject({ id: credential.id, label: "App" });
  });

  test("rejects tampered, revoked and expired tokens", async () => {
    const store = makeStore();
    const { credential, token } = await issue(store);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(store.authenticate(tampered)).toBeNull();
    expect(store.authenticate(`${token}x`)).toBeNull();
    expect(store.authenticate("Bearer nonsense")).toBeNull();

    expect(await store.revoke(credential.id)).toBe(true);
    expect(store.authenticate(token)).toBeNull();
    expect(await store.revoke(credential.id)).toBe(false);

    const expiring = await issue(store, { expiresAt: new Date(nowMs + 1_000).toISOString() });
    expect(store.authenticate(expiring.token)).not.toBeNull();
    nowMs += 1_000;
    expect(store.authenticate(expiring.token)).toBeNull();
  });

  test("records last use", async () => {
    const store = makeStore();
    const { token } = await issue(store);
    expect(store.list()[0]!.lastUsedAt).toBeNull();
    nowMs += 5_000;
    store.authenticate(token);
    expect(store.list()[0]!.lastUsedAt).toBe(new Date(nowMs).toISOString());
  });

  test("enforces allowed auth kinds without recording rejected use", async () => {
    const store = makeStore();
    const staticCred = await issue(store, { authKind: "token" });
    const oauthCred = await issue(store, { authKind: "oauth" });

    nowMs += 5_000;
    expect(store.authenticate(oauthCred.token, { oauth: false, bearerTokens: true })).toBeNull();
    expect(store.authenticate(staticCred.token, { oauth: true, bearerTokens: false })).toBeNull();

    // Rejected attempts do not stamp lastUsedAt.
    expect(store.list().find((c) => c.id === oauthCred.credential.id)?.lastUsedAt).toBeNull();
    expect(store.list().find((c) => c.id === staticCred.credential.id)?.lastUsedAt).toBeNull();

    expect(store.authenticate(staticCred.token, { oauth: false, bearerTokens: true })?.id).toBe(
      staticCred.credential.id,
    );
    expect(store.authenticate(oauthCred.token, { oauth: true, bearerTokens: false })?.id).toBe(
      oauthCred.credential.id,
    );
  });
});
