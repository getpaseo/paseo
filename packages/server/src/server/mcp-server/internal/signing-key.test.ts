import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import { mcpServerSchema } from "./schema.js";
import { loadSigningKey, SigningKeyError } from "./signing-key.js";

describe("loadSigningKey", () => {
  let home: string;
  let file: string;
  let database: DaemonDatabase;
  const logger = pino({ level: "silent" });
  const now = () => new Date("2026-01-01T00:00:00.000Z");

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-signing-key-"));
    file = path.join(home, "paseo.db");
    database = openDaemonDatabase({ path: file, modules: [mcpServerSchema], logger });
  });

  afterEach(async () => {
    database.close();
    await rm(home, { recursive: true, force: true });
  });

  function storedKeys(): unknown[] {
    return database.read((sql) => sql.all("SELECT * FROM mcp_server_oauth_keys"));
  }

  test("creates a 32-byte key in the daemon database once and keeps it across restarts", async () => {
    const key = loadSigningKey(database, now);
    expect(key).toHaveLength(32);
    expect(storedKeys()).toEqual([
      { id: 1, signing_key: key.toString("base64url"), created_at: "2026-01-01T00:00:00.000Z" },
    ]);

    database.close();
    database = openDaemonDatabase({ path: file, modules: [mcpServerSchema], logger });
    expect(loadSigningKey(database, now).equals(key)).toBe(true);
    expect(await readdir(home)).not.toContain("mcp-server");
  });

  test.each([
    ["too short", Buffer.alloc(16, 1).toString("base64url")],
    ["not base64url", "!".repeat(43)],
    ["empty", ""],
  ])("refuses a %s stored key instead of replacing it", (_name, stored) => {
    database.write((sql) =>
      sql.run(
        "INSERT INTO mcp_server_oauth_keys (id, signing_key, created_at) VALUES (1, ?, ?)",
        stored,
        "2026-01-01T00:00:00.000Z",
      ),
    );
    expect(() => loadSigningKey(database, now)).toThrow(SigningKeyError);
    expect(storedKeys()).toEqual([
      { id: 1, signing_key: stored, created_at: "2026-01-01T00:00:00.000Z" },
    ]);
  });
});
