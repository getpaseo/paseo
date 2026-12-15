import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Logger } from "pino";
import { z } from "zod";
import {
  DaemonPermissionSchema,
  McpServerAuthKindSchema,
  type DaemonPermission,
  type McpServerAuthKind,
  type McpServerCredential,
} from "@getpaseo/protocol/messages";
import type { DaemonDatabase } from "../../database/index.js";

const TOKEN_PREFIX = "pmcp";
const MAX_CREDENTIALS = 200;
// Last-used times are for display; writing one on every request would add a write per tool call.
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

interface CredentialRow {
  id: string;
  label: string;
  secret_hash: string;
  permissions_json: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  auth_kind: string;
  redirect_host: string | null;
}

const COLUMNS =
  "id, label, secret_hash, permissions_json, created_at, last_used_at, expires_at, auth_kind, redirect_host";

const StoredIsoTimestampSchema = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));

const StoredCredentialSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{16}$/),
  label: z.string(),
  secretHash: z.string().regex(/^[a-f0-9]{64}$/),
  permissions: z.array(DaemonPermissionSchema),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: StoredIsoTimestampSchema.nullable(),
  authKind: McpServerAuthKindSchema,
  redirectHost: z.string().nullable(),
});

type StoredCredential = z.infer<typeof StoredCredentialSchema>;

export class CredentialLimitError extends Error {
  constructor() {
    super(`MCP Server keeps at most ${MAX_CREDENTIALS} tokens and sign-ins. Revoke one first.`);
    this.name = "CredentialLimitError";
  }
}

export interface IssueCredentialInput {
  label: string;
  authKind: McpServerAuthKind;
  permissions: readonly DaemonPermission[];
  expiresAt: string | null;
  /** Where a signed-in app's browser returned. Null for tokens the owner created. */
  redirectHost: string | null;
}

export interface IssuedCredential {
  credential: McpServerCredential;
  token: string;
}

export interface CredentialStoreOptions {
  database: DaemonDatabase;
  now: () => Date;
  logger: Logger;
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function toCredential({ secretHash: _secret, ...credential }: StoredCredential) {
  return credential satisfies McpServerCredential;
}

function parsePermissions(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * A row this daemon cannot read, such as one naming a permission it does not know, is null. Such
 * a row grants nothing and is left as it is.
 */
function readRow(row: CredentialRow): StoredCredential | null {
  const parsed = StoredCredentialSchema.safeParse({
    id: row.id,
    label: row.label,
    secretHash: row.secret_hash,
    permissions: parsePermissions(row.permissions_json),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    authKind: row.auth_kind,
    redirectHost: row.redirect_host,
  });
  return parsed.success ? parsed.data : null;
}

// The secret is base64url, which may itself contain "_", so the format is matched whole.
const TOKEN_PATTERN = new RegExp(`^${TOKEN_PREFIX}_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$`);

function parseToken(token: string): { id: string; secret: string } | null {
  const match = TOKEN_PATTERN.exec(token);
  return match ? { id: match[1]!, secret: match[2]! } : null;
}

function matchesHash(secret: string, secretHash: string): boolean {
  const presented = Buffer.from(hashSecret(secret), "hex");
  const expected = Buffer.from(secretHash, "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Bearer tokens for the MCP Server, stored in the daemon database: those the owner created and
 * those issued to apps the owner approved. Open the database with `mcpServerSchema`.
 */
export class CredentialStore {
  private readonly listeners = new Set<() => void>();
  private readonly lastUsedWrittenAt = new Map<string, number>();

  constructor(private readonly options: CredentialStoreOptions) {}

  /** Called after every saved change, including a recorded use. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Newest first. Rows this daemon cannot read are left out. */
  list(): McpServerCredential[] {
    const rows = this.options.database.read((sql) =>
      sql.all<CredentialRow>(
        `SELECT ${COLUMNS} FROM mcp_server_credentials ORDER BY created_at DESC, id`,
      ),
    );
    const credentials: McpServerCredential[] = [];
    for (const row of rows) {
      const stored = this.readStored(row);
      if (stored) credentials.push(toCredential(stored));
    }
    return credentials;
  }

  /** The token is returned only here. The database keeps its hash. */
  issue(input: IssueCredentialInput): IssuedCredential {
    const id = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const stored: StoredCredential = {
      id,
      label: input.label,
      secretHash: hashSecret(secret),
      permissions: [...new Set(input.permissions)],
      createdAt: this.options.now().toISOString(),
      lastUsedAt: null,
      expiresAt: input.expiresAt,
      authKind: input.authKind,
      redirectHost: input.redirectHost,
    };
    this.options.database.write((sql) => {
      const count = sql.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM mcp_server_credentials",
      );
      if ((count?.count ?? 0) >= MAX_CREDENTIALS) throw new CredentialLimitError();
      sql.run(
        `INSERT INTO mcp_server_credentials (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        stored.id,
        stored.label,
        stored.secretHash,
        JSON.stringify(stored.permissions),
        stored.createdAt,
        stored.lastUsedAt,
        stored.expiresAt,
        stored.authKind,
        stored.redirectHost,
      );
    });
    this.notify();
    return { credential: toCredential(stored), token: `${TOKEN_PREFIX}_${id}_${secret}` };
  }

  /**
   * The credential a bearer token proves, or null. Only kinds in `accepted` count: a token of a
   * kind the owner turned off proves nothing and its use is not recorded.
   */
  authenticate(
    token: string,
    accepted: ReadonlySet<McpServerAuthKind>,
  ): McpServerCredential | null {
    const parsed = parseToken(token);
    if (!parsed) return null;
    const row = this.options.database.read((sql) =>
      sql.get<CredentialRow>(
        `SELECT ${COLUMNS} FROM mcp_server_credentials WHERE id = ?`,
        parsed.id,
      ),
    );
    const stored = row ? this.readStored(row) : null;
    if (!stored || !matchesHash(parsed.secret, stored.secretHash)) return null;
    if (!accepted.has(stored.authKind)) return null;
    const now = this.options.now();
    if (stored.expiresAt !== null) {
      const expiresAtMs = Date.parse(stored.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()) return null;
    }
    this.recordUse(stored.id, now);
    return toCredential({ ...stored, lastUsedAt: now.toISOString() });
  }

  revoke(id: string): boolean {
    const { changes } = this.options.database.write((sql) =>
      sql.run("DELETE FROM mcp_server_credentials WHERE id = ?", id),
    );
    this.lastUsedWrittenAt.delete(id);
    if (changes === 0) return false;
    this.notify();
    return true;
  }

  private readStored(row: CredentialRow): StoredCredential | null {
    const stored = readRow(row);
    if (!stored) {
      this.options.logger.warn(
        { credentialId: row.id },
        "MCP Server ignores a stored token it cannot read",
      );
    }
    return stored;
  }

  private recordUse(id: string, now: Date): void {
    const writtenAt = this.lastUsedWrittenAt.get(id);
    if (writtenAt !== undefined && now.getTime() - writtenAt < LAST_USED_WRITE_INTERVAL_MS) return;
    this.lastUsedWrittenAt.set(id, now.getTime());
    try {
      const { changes } = this.options.database.write((sql) =>
        sql.run(
          "UPDATE mcp_server_credentials SET last_used_at = ? WHERE id = ?",
          now.toISOString(),
          id,
        ),
      );
      if (changes > 0) this.notify();
    } catch (error) {
      // The token already proved itself; a failed display update does not refuse the request.
      this.options.logger.warn(
        { err: error, credentialId: id },
        "MCP Server could not record a token's use",
      );
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
