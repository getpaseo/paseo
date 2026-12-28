import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Logger } from "pino";
import {
  DAEMON_PERMISSIONS,
  type DaemonPermission,
  type McpServerAuthKind,
  type McpServerCredential,
} from "@getpaseo/protocol/messages";
import type { DaemonDatabase } from "../../database/index.js";

const TOKEN_PREFIX = "pmcp";
const TOKEN_ID_LENGTH = 16;
const TOKEN_SECRET_LENGTH = 43;
const TOKEN_SECRET_HASH_LENGTH = 64;
const TOKEN_TOTAL_LENGTH = TOKEN_PREFIX.length + 1 + TOKEN_ID_LENGTH + 1 + TOKEN_SECRET_LENGTH;
const MAX_CREDENTIALS = 200;
// Last-used times are for display; writing one on every request would add a write per tool call.
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

const DAEMON_PERMISSION_SET: ReadonlySet<string> = new Set(DAEMON_PERMISSIONS);

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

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

interface StoredCredential {
  id: string;
  label: string;
  secretHash: string;
  permissions: DaemonPermission[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  authKind: McpServerAuthKind;
  redirectHost: string | null;
}

interface StoredCredentialInternal {
  readonly credential: StoredCredential;
  readonly secretHashBuf: Buffer;
  readonly expiresAtMs: number | null;
}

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

function toCredential(credential: StoredCredential, lastUsedAt?: string): McpServerCredential {
  return {
    id: credential.id,
    label: credential.label,
    permissions: [...credential.permissions],
    createdAt: credential.createdAt,
    lastUsedAt: lastUsedAt ?? credential.lastUsedAt,
    expiresAt: credential.expiresAt,
    authKind: credential.authKind,
    redirectHost: credential.redirectHost,
  };
}

function isLowerHexRange(value: string, start: number, length: number): boolean {
  const end = start + length;
  for (let i = start; i < end; i += 1) {
    const ch = value.charCodeAt(i);
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) {
      return false;
    }
  }
  return true;
}

function isBase64UrlRange(value: string, start: number, length: number): boolean {
  const end = start + length;
  for (let i = start; i < end; i += 1) {
    const ch = value.charCodeAt(i);
    if (
      !(
        (ch >= 65 && ch <= 90) ||
        (ch >= 97 && ch <= 122) ||
        (ch >= 48 && ch <= 57) ||
        ch === 45 ||
        ch === 95
      )
    ) {
      return false;
    }
  }
  return true;
}

function isDigit(value: string, index: number): boolean {
  const ch = value.charCodeAt(index);
  return ch >= 48 && ch <= 57;
}

function parseFixedDigits(value: string, start: number, length: number): number {
  let result = 0;
  const end = start + length;
  for (let i = start; i < end; i += 1) {
    const ch = value.charCodeAt(i);
    if (ch < 48 || ch > 57) {
      return -1;
    }
    result = result * 10 + (ch - 48);
  }
  return result;
}

function hasValidIsoDateTimeParts(value: string): boolean {
  if (
    value.charCodeAt(4) !== 45 /* '-' */ ||
    value.charCodeAt(7) !== 45 /* '-' */ ||
    value.charCodeAt(10) !== 84 /* 'T' */ ||
    value.charCodeAt(13) !== 58 /* ':' */ ||
    value.charCodeAt(16) !== 58 /* ':' */
  ) {
    return false;
  }
  const year = parseFixedDigits(value, 0, 4);
  const month = parseFixedDigits(value, 5, 2);
  const day = parseFixedDigits(value, 8, 2);
  const hour = parseFixedDigits(value, 11, 2);
  const minute = parseFixedDigits(value, 14, 2);
  const second = parseFixedDigits(value, 17, 2);
  if (year < 0 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= maxDay;
}

function hasValidIsoOffset(value: string, start: number): boolean {
  const len = value.length;
  const tzCh = start < len ? value.charCodeAt(start) : -1;
  if (tzCh === 90 /* 'Z' */) {
    return start + 1 === len;
  }
  if (tzCh !== 43 /* '+' */ && tzCh !== 45 /* '-' */) {
    return false;
  }
  if (start + 6 !== len || value.charCodeAt(start + 3) !== 58 /* ':' */) {
    return false;
  }
  const tzHour = parseFixedDigits(value, start + 1, 2);
  const tzMinute = parseFixedDigits(value, start + 4, 2);
  return tzHour >= 0 && tzHour <= 23 && tzMinute >= 0 && tzMinute <= 59;
}

/**
 * Validates ISO-8601 datetime with timezone offset matching
 * `z.iso.datetime({ offset: true }).refine((v) => Number.isFinite(Date.parse(v)))`,
 * returning the parsed epoch ms or `null` if invalid.
 */
function parseIsoDateTimeOffsetMs(value: string): number | null {
  const len = value.length;
  if (len < 20 || !hasValidIsoDateTimeParts(value)) {
    return null;
  }
  let pos = 19;
  if (value.charCodeAt(pos) === 46 /* '.' */) {
    pos += 1;
    const fracStart = pos;
    while (pos < len && isDigit(value, pos)) {
      pos += 1;
    }
    if (pos === fracStart) {
      return null;
    }
  }
  if (!hasValidIsoOffset(value, pos)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function parsePermissions(json: string): DaemonPermission[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string" || !DAEMON_PERMISSION_SET.has(item)) {
      return null;
    }
  }
  return raw as DaemonPermission[];
}

function isAuthKind(value: string): value is McpServerAuthKind {
  return value === "token" || value === "oauth";
}

/**
 * A row this daemon cannot read, such as one naming a permission it does not know, is null. Such
 * a row grants nothing and is left as it is.
 */
function readRow(row: CredentialRow): StoredCredentialInternal | null {
  if (
    typeof row.id !== "string" ||
    row.id.length !== TOKEN_ID_LENGTH ||
    !isLowerHexRange(row.id, 0, TOKEN_ID_LENGTH)
  ) {
    return null;
  }
  if (typeof row.label !== "string") {
    return null;
  }
  if (
    typeof row.secret_hash !== "string" ||
    row.secret_hash.length !== TOKEN_SECRET_HASH_LENGTH ||
    !isLowerHexRange(row.secret_hash, 0, TOKEN_SECRET_HASH_LENGTH)
  ) {
    return null;
  }
  if (typeof row.created_at !== "string") {
    return null;
  }
  if (row.last_used_at !== null && typeof row.last_used_at !== "string") {
    return null;
  }
  if (row.redirect_host !== null && typeof row.redirect_host !== "string") {
    return null;
  }
  if (typeof row.auth_kind !== "string" || !isAuthKind(row.auth_kind)) {
    return null;
  }
  let expiresAtMs: number | null = null;
  if (row.expires_at !== null) {
    if (typeof row.expires_at !== "string") {
      return null;
    }
    expiresAtMs = parseIsoDateTimeOffsetMs(row.expires_at);
    if (expiresAtMs === null) {
      return null;
    }
  }
  const permissions = parsePermissions(row.permissions_json);
  if (permissions === null) {
    return null;
  }
  const credential: StoredCredential = {
    id: row.id,
    label: row.label,
    secretHash: row.secret_hash,
    permissions,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    authKind: row.auth_kind,
    redirectHost: row.redirect_host,
  };
  return {
    credential,
    secretHashBuf: Buffer.from(row.secret_hash, "hex"),
    expiresAtMs,
  };
}

// The secret is base64url, which may itself contain "_", so the format is matched whole.
function parseToken(token: string): { id: string; secret: string } | null {
  if (
    token.length !== TOKEN_TOTAL_LENGTH ||
    !token.startsWith("pmcp_") ||
    token.charCodeAt(21) !== 95 /* '_' */ ||
    !isLowerHexRange(token, 5, TOKEN_ID_LENGTH) ||
    !isBase64UrlRange(token, 22, TOKEN_SECRET_LENGTH)
  ) {
    return null;
  }
  return { id: token.slice(5, 21), secret: token.slice(22) };
}

function matchesHash(secret: string, expected: Buffer): boolean {
  const presented = createHash("sha256").update(secret).digest();
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Bearer tokens for the MCP Server, stored in the daemon database: those the owner created and
 * those issued to apps the owner approved. Open the database with `mcpServerSchema`.
 */
export class CredentialStore {
  private readonly listeners = new Set<() => void>();
  private readonly lastUsedWrittenAt = new Map<string, number>();
  private readonly cache = new Map<string, StoredCredentialInternal>();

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
      if (stored) credentials.push(toCredential(stored.credential));
    }
    return credentials;
  }

  /** The token is returned only here. The database keeps its hash. */
  issue(input: IssueCredentialInput): IssuedCredential {
    const id = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const secretHash = hashSecret(secret);
    const stored: StoredCredential = {
      id,
      label: input.label,
      secretHash,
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
    const expiresAtMs =
      stored.expiresAt === null ? null : parseIsoDateTimeOffsetMs(stored.expiresAt);
    if (stored.expiresAt === null || expiresAtMs !== null) {
      this.setCached({
        credential: stored,
        secretHashBuf: Buffer.from(secretHash, "hex"),
        expiresAtMs,
      });
    }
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
    let stored = this.cache.get(parsed.id) ?? null;
    if (!stored) {
      const row = this.options.database.read((sql) =>
        sql.get<CredentialRow>(
          `SELECT ${COLUMNS} FROM mcp_server_credentials WHERE id = ?`,
          parsed.id,
        ),
      );
      stored = row ? this.readStored(row) : null;
      if (!stored) return null;
      this.setCached(stored);
    }
    if (!matchesHash(parsed.secret, stored.secretHashBuf)) return null;
    if (!accepted.has(stored.credential.authKind)) return null;
    const now = this.options.now();
    const nowMs = now.getTime();
    if (stored.expiresAtMs !== null && stored.expiresAtMs <= nowMs) {
      this.cache.delete(stored.credential.id);
      return null;
    }
    this.recordUse(stored.credential.id, now, nowMs);
    return toCredential(stored.credential, now.toISOString());
  }

  revoke(id: string): boolean {
    const { changes } = this.options.database.write((sql) =>
      sql.run("DELETE FROM mcp_server_credentials WHERE id = ?", id),
    );
    this.lastUsedWrittenAt.delete(id);
    this.cache.delete(id);
    if (changes === 0) return false;
    this.notify();
    return true;
  }

  private setCached(entry: StoredCredentialInternal): void {
    const id = entry.credential.id;
    if (!this.cache.has(id) && this.cache.size >= MAX_CREDENTIALS) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(id, entry);
  }

  private readStored(row: CredentialRow): StoredCredentialInternal | null {
    const stored = readRow(row);
    if (!stored) {
      this.options.logger.warn(
        { credentialId: row.id },
        "MCP Server ignores a stored token it cannot read",
      );
    }
    return stored;
  }

  private recordUse(id: string, now: Date, nowMs: number): void {
    const writtenAt = this.lastUsedWrittenAt.get(id);
    if (writtenAt !== undefined && nowMs - writtenAt < LAST_USED_WRITE_INTERVAL_MS) return;
    this.lastUsedWrittenAt.set(id, nowMs);
    try {
      const { changes } = this.options.database.write((sql) =>
        sql.run(
          "UPDATE mcp_server_credentials SET last_used_at = ? WHERE id = ?",
          now.toISOString(),
          id,
        ),
      );
      if (changes > 0) {
        this.notify();
      } else {
        this.cache.delete(id);
      }
    } catch (error) {
      this.cache.delete(id);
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
