import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import type { McpServerAuthKind } from "@getpaseo/protocol/messages";
import { CredentialLimitError, CredentialStore } from "./credential-store.js";
import { mcpServerSchema } from "./schema.js";

const BOTH: ReadonlySet<McpServerAuthKind> = new Set(["token", "oauth"]);

describe("CredentialStore", () => {
  let home: string;
  let file: string;
  let database: DaemonDatabase;
  let nowMs: number;
  const now = () => new Date(nowMs);
  const logger = pino({ level: "silent" });

  function openDatabase(): DaemonDatabase {
    return openDaemonDatabase({ path: file, modules: [mcpServerSchema], logger });
  }

  function createStore(): CredentialStore {
    return new CredentialStore({ database, now, logger });
  }

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-credentials-"));
    file = path.join(home, "paseo.db");
    database = openDatabase();
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  });

  afterEach(async () => {
    database.close();
    await rm(home, { recursive: true, force: true });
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

  function storedRows(): unknown[] {
    return database.read((sql) => sql.all("SELECT * FROM mcp_server_credentials ORDER BY id"));
  }

  /** Writes a row directly, as another daemon version might have, and returns its token. */
  function insertRow(id: string, permissionsJson: string, expiresAt: string | null = null): string {
    const secret = randomBytes(32).toString("base64url");
    const insert =
      "INSERT INTO mcp_server_credentials " +
      "(id, label, secret_hash, permissions_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)";
    const hash = createHash("sha256").update(secret).digest("hex");
    database.write((sql) =>
      sql.run(insert, id, "Bot", hash, permissionsJson, "2026-01-01T00:00:00.000Z", expiresAt),
    );
    return `pmcp_${id}_${secret}`;
  }

  test("every issued token authenticates, including secrets that contain underscores", () => {
    const store = createStore();
    for (let index = 0; index < 50; index += 1) {
      const { credential, token } = issue(store);
      expect(token).toMatch(/^pmcp_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
      expect(store.authenticate(token, BOTH)?.id).toBe(credential.id);
    }
  });

  test("keeps only hashes in the private daemon database and survives a restart", async () => {
    const store = createStore();
    const { credential, token } = issue(store);
    expect(credential.permissions).toEqual(["daemon.read", "workspace.read"]);
    expect(storedRows()).toEqual([
      {
        id: credential.id,
        label: "App",
        secret_hash: createHash("sha256").update(token.slice(-43)).digest("hex"),
        permissions_json: '["daemon.read","workspace.read"]',
        created_at: "2026-01-01T00:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        auth_kind: "token",
        redirect_host: null,
      },
    ]);
    // Windows has no POSIX file modes.
    if (process.platform !== "win32") {
      for (const name of ["paseo.db", "paseo.db-wal", "paseo.db-shm"]) {
        expect((await stat(path.join(home, name))).mode & 0o777, name).toBe(0o600);
      }
    }

    database.close();
    expect((await readFile(file)).includes(token.slice(-43))).toBe(false);
    expect(await readdir(home)).not.toContain("mcp-server");
    database = openDatabase();
    const reopened = createStore();
    expect(reopened.list()).toEqual([credential]);
    expect(reopened.authenticate(token, BOTH)).toMatchObject({ id: credential.id, label: "App" });
  });

  test("rejects tampered, revoked and expired tokens", () => {
    const store = createStore();
    const { credential, token } = issue(store);
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(store.authenticate(tampered, BOTH)).toBeNull();
    expect(store.authenticate(`${token}x`, BOTH)).toBeNull();
    expect(store.authenticate("Bearer nonsense", BOTH)).toBeNull();

    expect(store.revoke(credential.id)).toBe(true);
    expect(store.authenticate(token, BOTH)).toBeNull();
    expect(store.revoke(credential.id)).toBe(false);

    const expiring = issue(store, new Date(nowMs + 1_000).toISOString());
    expect(store.authenticate(expiring.token, BOTH)).not.toBeNull();
    nowMs += 1_000;
    expect(store.authenticate(expiring.token, BOTH)).toBeNull();
  });

  test("keeps at most 200 tokens", () => {
    const store = createStore();
    for (let index = 0; index < 200; index += 1) issue(store);
    expect(() => issue(store)).toThrow(CredentialLimitError);
    expect(store.list()).toHaveLength(200);

    store.revoke(store.list()[0]!.id);
    expect(() => issue(store)).not.toThrow();
  });

  test("saves last use at most once a minute per token, and announces each save", () => {
    const store = createStore();
    const first = issue(store);
    const second = issue(store);
    let changes = 0;
    store.subscribe(() => {
      changes += 1;
    });
    const lastUsed = (id: string) => store.list().find((entry) => entry.id === id)!.lastUsedAt;
    const startedAt = new Date(nowMs).toISOString();

    store.authenticate(first.token, BOTH);
    expect(lastUsed(first.credential.id)).toBe(startedAt);
    expect(changes).toBe(1);

    nowMs += 59_999;
    store.authenticate(first.token, BOTH);
    expect(lastUsed(first.credential.id)).toBe(startedAt);
    expect(changes).toBe(1);

    // The interval is per token.
    store.authenticate(second.token, BOTH);
    expect(lastUsed(second.credential.id)).toBe(new Date(nowMs).toISOString());
    expect(changes).toBe(2);

    nowMs += 1;
    store.authenticate(first.token, BOTH);
    expect(lastUsed(first.credential.id)).toBe(new Date(nowMs).toISOString());
    expect(changes).toBe(3);
  });

  test("a stored row it cannot read grants nothing and stays as it was", () => {
    const store = createStore();
    const valid = issue(store);
    const unreadable = [
      // A permission from a newer daemon.
      { id: "0123456789abcdef", permissions: '["daemon.read","future.permission"]' },
      { id: "fedcba9876543210", permissions: "not json" },
    ].map(({ id, permissions }) => insertRow(id, permissions));
    const before = storedRows();

    for (const token of unreadable) {
      expect(store.authenticate(token, BOTH)).toBeNull();
    }
    expect(store.list().map((entry) => entry.id)).toEqual([valid.credential.id]);
    expect(storedRows()).toEqual(before);
  });

  test("a stored row with a malformed expiry grants nothing, is omitted from list, and stays as it was", () => {
    const store = createStore();
    const valid = issue(store);
    const malformedToken = insertRow("abcdef0123456789", '["daemon.read"]', "not-a-date");
    const before = storedRows();

    expect(store.authenticate(malformedToken, BOTH)).toBeNull();
    expect(store.list().map((entry) => entry.id)).toEqual([valid.credential.id]);
    expect(storedRows()).toEqual(before);
  });

  test("an app's sign-in token records its kind and redirect host, and counts only where its kind is accepted", () => {
    const store = createStore();
    const token = issue(store);
    const signIn = store.issue({
      label: "Claude",
      authKind: "oauth",
      permissions: ["daemon.read"],
      expiresAt: null,
      redirectHost: "claude.ai",
    });
    expect(signIn.token).toMatch(/^pmcp_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(signIn.credential).toMatchObject({ authKind: "oauth", redirectHost: "claude.ai" });

    expect(store.authenticate(signIn.token, new Set(["token"]))).toBeNull();
    expect(store.authenticate(token.token, new Set(["oauth"]))).toBeNull();
    // A refused token is not recorded as used.
    expect(store.list().every((entry) => entry.lastUsedAt === null)).toBe(true);

    expect(store.authenticate(signIn.token, new Set(["oauth"]))?.id).toBe(signIn.credential.id);
    expect(store.authenticate(token.token, new Set(["token"]))?.id).toBe(token.credential.id);
  });

  test("tokens saved before sign-in existed read as owner-created tokens", () => {
    database.close();
    const v1 = path.join(home, "v1.db");
    const v1Schema = {
      name: mcpServerSchema.name,
      migrations: mcpServerSchema.migrations.slice(0, 1),
    };
    database = openDaemonDatabase({ path: v1, modules: [v1Schema], logger });
    const token = insertRow("0123456789abcdef", '["daemon.read"]');
    database.close();

    database = openDaemonDatabase({ path: v1, modules: [mcpServerSchema], logger });
    const store = createStore();
    expect(store.list()).toEqual([
      expect.objectContaining({ id: "0123456789abcdef", authKind: "token", redirectHost: null }),
    ]);
    expect(store.authenticate(token, new Set(["token"]))?.id).toBe("0123456789abcdef");
  });
});
