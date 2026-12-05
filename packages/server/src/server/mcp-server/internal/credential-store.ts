import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  DaemonPermissionSchema,
  type DaemonPermission,
  type McpServerAuthKind,
  type McpServerCredential,
} from "@getpaseo/protocol/messages";
import { writePrivateFileAtomic } from "../../private-files.js";

const TOKEN_PREFIX = "pmcp";
const ID_PATTERN = /^[a-f0-9]{16}$/;
const MAX_CREDENTIALS = 200;
// Last-used times are for display; writing them on every request would rewrite the file per call.
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

const StoredCredentialSchema = z.object({
  id: z.string().regex(ID_PATTERN),
  label: z.string(),
  authKind: z.enum(["oauth", "token"]),
  secretHash: z.string(),
  permissions: z.array(DaemonPermissionSchema),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  redirectHost: z.string().nullable(),
});

const StoredFileSchema = z.object({
  version: z.literal(1),
  credentials: z.array(StoredCredentialSchema),
});

type StoredCredential = z.infer<typeof StoredCredentialSchema>;

export class CredentialLimitError extends Error {
  constructor() {
    super(`MCP Server keeps at most ${MAX_CREDENTIALS} connections. Revoke one first.`);
    this.name = "CredentialLimitError";
  }
}

export interface IssueCredentialInput {
  label: string;
  authKind: McpServerAuthKind;
  permissions: readonly DaemonPermission[];
  expiresAt: string | null;
  redirectHost: string | null;
}

export interface IssuedCredential {
  credential: McpServerCredential;
  token: string;
}

export interface AllowedCredentialKinds {
  oauth: boolean;
  bearerTokens: boolean;
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function toCredential({ secretHash: _secret, ...credential }: StoredCredential) {
  return structuredClone(credential) satisfies McpServerCredential;
}

// The secret is base64url, which may itself contain "_", so the format is matched whole.
const TOKEN_PATTERN = new RegExp(`^${TOKEN_PREFIX}_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$`);

function parseToken(token: string): { id: string; secret: string } | null {
  const match = TOKEN_PATTERN.exec(token);
  return match ? { id: match[1]!, secret: match[2]! } : null;
}

function isAuthKindAllowed(kind: McpServerAuthKind, allowed?: AllowedCredentialKinds): boolean {
  if (!allowed) return true;
  return kind === "oauth" ? allowed.oauth : allowed.bearerTokens;
}

/**
 * Bearer credentials for the MCP Server, issued by OAuth or created by the owner. The file holds
 * only SHA-256 hashes of the secrets, so reading it does not reveal a usable token.
 */
export class CredentialStore {
  private credentials = new Map<string, StoredCredential>();
  private readonly listeners = new Set<() => void>();
  private writes: Promise<void> = Promise.resolve();
  private readonly lastUsedWrittenAt = new Map<string, number>();

  constructor(
    private readonly filePath: string,
    private readonly now: () => Date,
  ) {}

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const parsed = StoredFileSchema.parse(JSON.parse(raw));
    this.credentials = new Map(parsed.credentials.map((entry) => [entry.id, entry]));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): McpServerCredential[] {
    return [...this.credentials.values()]
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(toCredential);
  }

  async issue(input: IssueCredentialInput): Promise<IssuedCredential> {
    if (this.credentials.size >= MAX_CREDENTIALS) throw new CredentialLimitError();
    const id = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const stored: StoredCredential = {
      id,
      label: input.label,
      authKind: input.authKind,
      secretHash: hashSecret(secret),
      permissions: [...new Set(input.permissions)],
      createdAt: this.now().toISOString(),
      lastUsedAt: null,
      expiresAt: input.expiresAt,
      redirectHost: input.redirectHost,
    };
    this.credentials.set(id, stored);
    await this.persist();
    return { credential: toCredential(stored), token: `${TOKEN_PREFIX}_${id}_${secret}` };
  }

  /** The credential a bearer token proves, or null. Records the use. */
  authenticate(token: string, allowedKinds?: AllowedCredentialKinds): McpServerCredential | null {
    const parsed = parseToken(token);
    if (!parsed) return null;
    const stored = this.credentials.get(parsed.id);
    if (!stored) return null;
    const presented = Buffer.from(hashSecret(parsed.secret), "hex");
    const expected = Buffer.from(stored.secretHash, "hex");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    if (!isAuthKindAllowed(stored.authKind, allowedKinds)) return null;
    const now = this.now();
    if (stored.expiresAt !== null && Date.parse(stored.expiresAt) <= now.getTime()) return null;
    this.recordUse(stored, now);
    return toCredential(stored);
  }

  async revoke(id: string): Promise<boolean> {
    if (!this.credentials.delete(id)) return false;
    this.lastUsedWrittenAt.delete(id);
    await this.persist();
    return true;
  }

  /** Waits for writes already started, for orderly shutdown and tests. */
  flush(): Promise<void> {
    return this.writes;
  }

  private recordUse(stored: StoredCredential, now: Date): void {
    stored.lastUsedAt = now.toISOString();
    const writtenAt = this.lastUsedWrittenAt.get(stored.id);
    if (writtenAt !== undefined && now.getTime() - writtenAt < LAST_USED_WRITE_INTERVAL_MS) return;
    this.lastUsedWrittenAt.set(stored.id, now.getTime());
    void this.persist().catch(() => undefined);
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(
      { version: 1, credentials: [...this.credentials.values()] },
      null,
      2,
    );
    const write = this.writes.then(() => writePrivateFileAtomic(this.filePath, snapshot));
    this.writes = write.catch(() => undefined);
    for (const listener of this.listeners) listener();
    return write;
  }
}
