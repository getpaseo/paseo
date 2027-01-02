import type {
  AccessAccountEntry,
  AccessAccountSummary,
  AccessAccountUpdateRequest,
  AccessAccountUpsertExternalInput,
  AccessCredentialSummary,
  AccessInvitationSummary,
  AccessInvitationTargetKind,
  AccessMode,
  AccessPolicy,
  DaemonPermission,
  KnownHelloRejectedReason,
} from "@getpaseo/protocol/messages";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { isDaemonPermission, OWNER_PERMISSIONS } from "../../authorization/index.js";
import type { DaemonDatabase, ReadSql, WriteSql } from "../../database/index.js";
import { applyRecordPatch } from "../../record-patch.js";
import { sha256Hex } from "./crypto.js";
import { AccessError } from "./errors.js";

interface PolicyRow {
  mode: AccessMode;
  relay_requires_auth: number;
  updated_at: string;
}

interface AccountRow {
  id: string;
  service: number;
  label: string;
  avatar_revision: string | null;
  permissions_json: string;
  metadata_json: string;
  created_at: string;
  revoked_at: string | null;
}

interface CredentialRow {
  id: string;
  account_id: string;
  alg: "ed25519";
  public_key_b64: string;
  label: string;
  client_type: string;
  created_at: string;
  last_used_at: string;
  revoked_at: string | null;
  expires_at: string | null;
}

interface InvitationRow {
  id: string;
  token_hash: string;
  target_kind: AccessInvitationTargetKind;
  target_account_id: string | null;
  target_label: string | null;
  target_permissions_json: string | null;
  expires_at: string;
  created_by_account_id: string;
  created_at: string;
  consumed_at: string | null;
}

/** A home that has never stored access control. */
export const UNSTORED_POLICY = { mode: "open", relayRequiresAuth: false } as const;

const SELECT_ACCOUNTS =
  "SELECT id, service, label, avatar_revision, permissions_json, metadata_json, created_at, revoked_at FROM accounts";

const SELECT_CREDENTIALS =
  "SELECT id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at, expires_at FROM device_credentials";

/** The editable fields of an account, as the protocol defines them. */
export type AccountPatch = Omit<AccessAccountUpdateRequest, "type" | "requestId" | "accountId">;

export interface ResolvedAccountRecord extends AccessAccountSummary {
  permissions: DaemonPermission[];
  metadata: Record<string, JsonValue>;
  createdAt: string;
  revokedAt: string | null;
}

export interface ResolvedDeviceCredential {
  credential: AccessCredentialSummary;
  account: ResolvedAccountRecord;
  /** True when reconnect refreshed stored label or client_type. */
  metadataChanged: boolean;
}

/**
 * A sign-in, not signed out, that another account's enrollment took the key from. Its connections
 * may still be open, expired or not.
 */
export interface ReplacedCredential {
  credentialId: string;
  accountId: string;
}

/** The input needed to sign in the acting device when a host change requires one. */
export interface EnrollCallerDeviceInput {
  accountId: string;
  alg: "ed25519";
  publicKeyB64: string;
  /** Explicit device label, or `null` to preserve an existing label on update. */
  label: string | null;
  clientType: string;
  /** The caller's connection already stands on a saved sign-in, which this must not renew. */
  onSavedSignIn: boolean;
}

/**
 * What enrolling a key does to the expiry its sign-in already has. A device asking to sign in
 * clears it. Keeping a caller signed in asks for no such thing: it keeps an expiry still ahead, and
 * keeps a passed one too for a caller on a saved sign-in, whose connection outlives the expiry.
 */
type ExpiryOnEnroll = "clear" | "keep_live" | "keep";

interface UpsertedCredential {
  credential: AccessCredentialSummary;
  created: boolean;
  replaced: ReplacedCredential | null;
}

export type InviteRedemptionResult =
  | {
      kind: "redeemed";
      invitationId: string;
      createdAccount: boolean;
      account: ResolvedAccountRecord;
      credential: AccessCredentialSummary;
      replaced: ReplacedCredential | null;
    }
  | {
      kind: "rejected";
      reason: KnownHelloRejectedReason;
      message: string;
    };

export function parsePermissionsJson(raw: string | null): DaemonPermission[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const unique: DaemonPermission[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (typeof item === "string" && isDaemonPermission(item) && !seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique;
}

// Only this store writes the column, always from a validated record.
function parseMetadataJson(raw: string): Record<string, JsonValue> {
  return JSON.parse(raw) as Record<string, JsonValue>;
}

function resolveAccountPermissions(row: AccountRow): DaemonPermission[] {
  // Built-in owner always resolves live OWNER_PERMISSIONS in code.
  if (row.id === "owner") {
    return [...OWNER_PERMISSIONS];
  }
  return parsePermissionsJson(row.permissions_json);
}

function haveSamePermissions(
  a: readonly DaemonPermission[],
  b: readonly DaemonPermission[],
): boolean {
  return a.length === b.length && a.every((perm) => b.includes(perm));
}

function toResolvedAccount(row: AccountRow): ResolvedAccountRecord {
  return {
    ...toAccountSummary(row),
    permissions: resolveAccountPermissions(row),
    metadata: parseMetadataJson(row.metadata_json),
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

function toAccountSummary(row: AccountRow): AccessAccountSummary {
  return {
    id: row.id,
    service: row.service === 1,
    label: row.label,
    avatarRevision: row.avatar_revision,
  };
}

/** The directory entry an account manager sees. */
function toManagerEntry(
  row: AccountRow,
  details: {
    permissions: DaemonPermission[];
    metadata: Record<string, JsonValue>;
    credentials: AccessCredentialSummary[];
  },
): AccessAccountEntry {
  return { ...toAccountSummary(row), ...details, createdAt: row.created_at };
}

/**
 * The directory entry a caller without access.manage sees: no permissions, metadata or dates, and
 * devices only on the caller's own account.
 */
export function toPublicAccountEntry(
  account: Pick<AccessAccountEntry, "id" | "service" | "label" | "avatarRevision" | "credentials">,
  selfAccountId: string | undefined,
): AccessAccountEntry {
  const entry: AccessAccountEntry = {
    id: account.id,
    service: account.service,
    label: account.label,
    avatarRevision: account.avatarRevision,
  };
  if (account.id === selfAccountId && account.credentials !== undefined) {
    entry.credentials = account.credentials;
  }
  return entry;
}

function toCredentialSummary(row: CredentialRow): AccessCredentialSummary {
  return {
    id: row.id,
    accountId: row.account_id,
    alg: row.alg,
    publicKeyB64: row.public_key_b64,
    label: row.label,
    clientType: row.client_type,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

/** A time that cannot be read counts as passed, so access fails closed. */
export function hasExpired(expiresAt: string, nowMs: number): boolean {
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs;
}

/** Whether a credential still signs its device in: neither signed out nor expired. */
function isLiveCredential(
  row: Pick<CredentialRow, "revoked_at" | "expires_at">,
  nowMs: number,
): boolean {
  if (row.revoked_at !== null) return false;
  return row.expires_at === null || !hasExpired(row.expires_at, nowMs);
}

function toLiveCredentialSummaries(
  rows: readonly CredentialRow[],
  nowMs: number,
): AccessCredentialSummary[] {
  return rows.filter((row) => isLiveCredential(row, nowMs)).map(toCredentialSummary);
}

function toInvitationSummary(row: InvitationRow): AccessInvitationSummary {
  return {
    id: row.id,
    targetKind: row.target_kind,
    targetAccountId: row.target_account_id,
    targetLabel: row.target_label,
    targetPermissions: row.target_permissions_json
      ? parsePermissionsJson(row.target_permissions_json)
      : null,
    expiresAt: row.expires_at,
    createdByAccountId: row.created_by_account_id,
    createdAt: row.created_at,
  };
}

function toPolicy(row: PolicyRow): AccessPolicy {
  return {
    mode: row.mode,
    // Protected mode covers the relay, whatever the column says.
    relayRequiresAuth: row.relay_requires_auth === 1 || row.mode === "protected",
    updatedAt: row.updated_at,
  };
}

export class InviteRollbackError extends Error {
  constructor(
    readonly reason: KnownHelloRejectedReason,
    message: string,
  ) {
    super(message);
  }
}

export function resolveNextAccessPolicy(
  previousPolicy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">,
  input: { mode?: AccessMode; relayRequiresAuth?: boolean },
): { mode: AccessMode; relayRequiresAuth: boolean } {
  const mode = input.mode ?? previousPolicy.mode;
  // A one-way latch: once relay clients need an invitation, nothing written here lifts that.
  const relayRequiresAuth =
    previousPolicy.relayRequiresAuth || mode === "protected" || input.relayRequiresAuth === true;
  return { mode, relayRequiresAuth };
}

/** Redeeming and cancelling an invitation both consume it. */
const SPENT_INVITE = {
  ok: false,
  reason: "invite_used",
  message: "Invite was already used or cancelled",
} as const;

function checkInvitationEligibility<Row extends { consumed_at: string | null; expires_at: string }>(
  row: Row | undefined,
  nowMs: number,
):
  | { ok: true; row: Row }
  | { ok: false; reason: "invalid_invite" | "invite_expired" | "invite_used"; message: string } {
  if (!row) {
    return { ok: false, reason: "invalid_invite", message: "Invite is invalid" };
  }
  if (row.consumed_at !== null) return SPENT_INVITE;
  if (hasExpired(row.expires_at, nowMs)) {
    return { ok: false, reason: "invite_expired", message: "Invite has expired" };
  }
  return { ok: true, row };
}

/** Keeps what another store records about an account in step with the account's revocation. */
type AccountRevocationCleanup = (
  sql: WriteSql,
  revoked: { accountId: string; nowIso: string },
) => void;

export class AccessStore {
  private readonly revocationCleanups: AccountRevocationCleanup[] = [];

  constructor(
    private readonly database: DaemonDatabase,
    private readonly now: () => Date,
    private readonly randomBytes: (size: number) => Buffer,
  ) {
    this.ensureSeedRows();
  }

  private ensureSeedRows(): void {
    const nowIso = this.now().toISOString();
    this.database.write((sql) => {
      sql.run(
        "INSERT OR IGNORE INTO access_policy (id, mode, relay_requires_auth, updated_at) VALUES (1, 'open', 0, ?)",
        nowIso,
      );
      sql.run(
        "INSERT OR IGNORE INTO accounts (id, label, avatar_revision, permissions_json, created_at, revoked_at) VALUES ('owner', 'Owner', NULL, ?, ?, NULL)",
        JSON.stringify(OWNER_PERMISSIONS),
        nowIso,
      );
    });
  }

  getPolicy(): AccessPolicy {
    return this.database.read((sql) => {
      const row = sql.get<PolicyRow>(
        "SELECT mode, relay_requires_auth, updated_at FROM access_policy WHERE id = 1",
      );
      if (!row) {
        return { ...UNSTORED_POLICY, updatedAt: this.now().toISOString() };
      }
      return toPolicy(row);
    });
  }

  getAccount(accountId: string): ResolvedAccountRecord | null {
    return this.database.read((sql) => {
      const row = sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = ?`, accountId);
      return row ? toResolvedAccount(row) : null;
    });
  }

  /** Whether anyone but the Owner has had an account here, including one since revoked. */
  hasEverHadCollaborator(): boolean {
    return this.database.read(
      (sql) =>
        sql.get<{ id: string }>(
          "SELECT id FROM accounts WHERE service = 0 AND id <> 'owner' LIMIT 1",
        ) !== undefined,
    );
  }

  getActiveAccountSummary(accountId: string): AccessAccountSummary | null {
    return this.database.read((sql) => {
      const row = sql.get<AccountRow>(
        `${SELECT_ACCOUNTS} WHERE id = ? AND revoked_at IS NULL`,
        accountId,
      );
      return row ? toAccountSummary(row) : null;
    });
  }

  ensureServiceAccount(input: {
    id: string;
    label: string;
    permissions: readonly DaemonPermission[];
    metadata: Record<string, JsonValue>;
  }): ResolvedAccountRecord {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      sql.run(
        "INSERT OR IGNORE INTO accounts (id, service, label, avatar_revision, permissions_json, metadata_json, created_at, revoked_at) " +
          "VALUES (?, 1, ?, NULL, ?, ?, ?, NULL)",
        input.id,
        input.label,
        JSON.stringify([...new Set(input.permissions)]),
        JSON.stringify(input.metadata),
        nowIso,
      );
      const row = sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = ?`, input.id);
      if (!row) {
        throw new Error(`Failed to ensure service account: ${input.id}`);
      }
      return toResolvedAccount(row);
    });
  }

  setPolicy(input: {
    mode?: AccessMode;
    relayRequiresAuth?: boolean;
    enrollCallerDevice?: EnrollCallerDeviceInput;
  }): {
    policy: AccessPolicy;
    enrolledCredential: AccessCredentialSummary | null;
    replaced: ReplacedCredential | null;
  } {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const currentRow = sql.get<PolicyRow>(
        "SELECT mode, relay_requires_auth, updated_at FROM access_policy WHERE id = 1",
      );
      const previousPolicy = currentRow
        ? toPolicy(currentRow)
        : { mode: "open" as const, relayRequiresAuth: false, updatedAt: nowIso };
      const { mode: nextMode, relayRequiresAuth: nextRelayRequiresAuth } = resolveNextAccessPolicy(
        previousPolicy,
        input,
      );

      sql.run(
        "INSERT INTO access_policy (id, mode, relay_requires_auth, updated_at) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, relay_requires_auth = excluded.relay_requires_auth, updated_at = excluded.updated_at",
        nextMode,
        nextRelayRequiresAuth ? 1 : 0,
        nowIso,
      );

      const enrolled = input.enrollCallerDevice
        ? this.enrollCallerDeviceInTx(sql, input.enrollCallerDevice, nowIso)
        : null;

      return {
        policy: {
          mode: nextMode,
          relayRequiresAuth: nextRelayRequiresAuth,
          updatedAt: nowIso,
        },
        enrolledCredential: enrolled?.credential ?? null,
        replaced: enrolled?.replaced ?? null,
      };
    });
  }

  enrollCallerDevice(input: EnrollCallerDeviceInput): UpsertedCredential {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => this.enrollCallerDeviceInTx(sql, input, nowIso));
  }

  private enrollCallerDeviceInTx(
    sql: WriteSql,
    input: EnrollCallerDeviceInput,
    nowIso: string,
  ): UpsertedCredential {
    const account = sql.get<AccountRow>(
      `${SELECT_ACCOUNTS} WHERE id = ? AND revoked_at IS NULL`,
      input.accountId,
    );
    if (!account) {
      throw new AccessError("account_revoked", "Account is revoked or missing");
    }
    return this.upsertDeviceCredentialInTx(sql, {
      accountId: account.id,
      alg: input.alg,
      publicKeyB64: input.publicKeyB64,
      label: input.label,
      clientType: input.clientType,
      nowIso,
      allowReassignAccount: false,
      expiry: input.onSavedSignIn ? "keep" : "keep_live",
    });
  }

  listAccounts(options: { includeSensitive: boolean; selfAccountId: string | undefined }): {
    accounts: AccessAccountEntry[];
    invitations?: AccessInvitationSummary[];
  } {
    const now = this.now();
    const nowIso = now.toISOString();
    return this.database.read((sql) => {
      const accountRows = sql.all<AccountRow>(
        `${SELECT_ACCOUNTS} WHERE revoked_at IS NULL ORDER BY CASE WHEN id = 'owner' THEN 0 ELSE 1 END, created_at ASC`,
      );

      const credentialRows = sql.all<CredentialRow>(
        `${SELECT_CREDENTIALS} WHERE revoked_at IS NULL ORDER BY created_at ASC`,
      );
      const credentialsByAccount = new Map<string, AccessCredentialSummary[]>();
      for (const credential of toLiveCredentialSummaries(credentialRows, now.getTime())) {
        const list = credentialsByAccount.get(credential.accountId) ?? [];
        list.push(credential);
        credentialsByAccount.set(credential.accountId, list);
      }

      if (!options.includeSensitive) {
        return {
          accounts: accountRows.map((row) =>
            toPublicAccountEntry(
              { ...toAccountSummary(row), credentials: credentialsByAccount.get(row.id) ?? [] },
              options.selfAccountId,
            ),
          ),
        };
      }

      const accounts = accountRows.map((row) =>
        toManagerEntry(row, {
          permissions: resolveAccountPermissions(row),
          metadata: parseMetadataJson(row.metadata_json),
          credentials: credentialsByAccount.get(row.id) ?? [],
        }),
      );

      const invitations = this.listPendingInvitationsInTx(sql, nowIso);
      return { accounts, invitations };
    });
  }

  updateAccount(
    targetAccountId: string,
    patch: AccountPatch,
  ): { account: AccessAccountEntry; labelChanged: boolean; permissionsChanged: boolean } {
    return this.database.write((sql) => {
      const existing = sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = ?`, targetAccountId);
      if (!existing) {
        throw new AccessError("account_not_found", "Account not found");
      }
      if (existing.revoked_at !== null) {
        throw new AccessError("account_revoked", "Account is revoked");
      }
      if (existing.id === "owner" && patch.permissions !== undefined) {
        throw new AccessError(
          "invalid_input",
          "Built-in owner account permissions cannot be changed",
        );
      }

      const nextLabel = patch.label !== undefined ? patch.label.trim() : existing.label;
      if (nextLabel.length === 0) {
        throw new AccessError("invalid_input", "Account label cannot be empty");
      }
      let nextPermissions: DaemonPermission[];
      if (existing.id === "owner") {
        nextPermissions = [...OWNER_PERMISSIONS];
      } else if (patch.permissions !== undefined) {
        nextPermissions = [...new Set(patch.permissions)];
      } else {
        nextPermissions = resolveAccountPermissions(existing);
      }

      return this.applyAccountRowUpdateInTx(sql, existing, {
        label: nextLabel,
        service: existing.service,
        permissions: nextPermissions,
        metadataPatch: patch.metadata,
        reactivate: false,
      });
    });
  }

  private applyAccountRowUpdateInTx(
    sql: WriteSql,
    existing: AccountRow,
    next: {
      label: string;
      service: number;
      permissions: DaemonPermission[];
      metadataPatch: Record<string, JsonValue> | undefined;
      reactivate: boolean;
    },
  ): { account: AccessAccountEntry; labelChanged: boolean; permissionsChanged: boolean } {
    const wasRevoked = existing.revoked_at !== null;
    const previousPermissions = resolveAccountPermissions(existing);
    const permissionsChanged =
      (wasRevoked && next.reactivate) ||
      !haveSamePermissions(previousPermissions, next.permissions);
    const labelChanged = existing.label !== next.label;
    const nextMetadata = applyRecordPatch<JsonValue>(
      parseMetadataJson(existing.metadata_json),
      next.metadataPatch ?? {},
    );

    sql.run(
      next.reactivate
        ? "UPDATE accounts SET label = ?, service = ?, permissions_json = ?, metadata_json = ?, revoked_at = NULL WHERE id = ?"
        : "UPDATE accounts SET label = ?, service = ?, permissions_json = ?, metadata_json = ? WHERE id = ?",
      next.label,
      next.service,
      JSON.stringify(next.permissions),
      JSON.stringify(nextMetadata),
      existing.id,
    );

    const credentialRows = sql.all<CredentialRow>(
      `${SELECT_CREDENTIALS} WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at ASC`,
      existing.id,
    );
    const credentials = toLiveCredentialSummaries(credentialRows, this.now().getTime());

    return {
      account: toManagerEntry(
        { ...existing, label: next.label, service: next.service },
        { permissions: next.permissions, metadata: nextMetadata, credentials },
      ),
      labelChanged,
      permissionsChanged,
    };
  }

  setAvatarRevision(accountId: string, avatarRevision: string | null): void {
    this.database.write((sql) => {
      const result = sql.run(
        "UPDATE accounts SET avatar_revision = ? WHERE id = ? AND revoked_at IS NULL",
        avatarRevision,
        accountId,
      );
      if (result.changes === 0) {
        const existing = sql.get<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM accounts WHERE id = ?",
          accountId,
        );
        if (!existing) {
          throw new AccessError("account_not_found", "Account not found");
        }
        throw new AccessError("account_revoked", "Account is revoked");
      }
    });
  }

  revokeAccount(accountId: string): boolean {
    if (accountId === "owner") {
      throw new AccessError("cannot_revoke_owner", "Built-in owner account cannot be revoked");
    }
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const existing = sql.get<{ revoked_at: string | null }>(
        "SELECT revoked_at FROM accounts WHERE id = ?",
        accountId,
      );
      if (!existing || existing.revoked_at !== null) {
        return false;
      }
      sql.run(
        "UPDATE accounts SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        nowIso,
        accountId,
      );
      sql.run(
        "UPDATE device_credentials SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL",
        nowIso,
        accountId,
      );
      sql.run(
        "UPDATE pairing_invitations SET consumed_at = ? WHERE (target_account_id = ? OR created_by_account_id = ?) AND consumed_at IS NULL",
        nowIso,
        accountId,
        accountId,
      );
      for (const cleanUp of this.revocationCleanups) cleanUp(sql, { accountId, nowIso });
      return true;
    });
  }

  /** Runs in the transaction that revokes an account, for records kept about it elsewhere. */
  onAccountRevokedInTx(cleanUp: AccountRevocationCleanup): void {
    this.revocationCleanups.push(cleanUp);
  }

  getCredential(credentialId: string): { accountId: string; publicKeyB64: string } | null {
    const row = this.database.read((sql) =>
      sql.get<{ account_id: string; public_key_b64: string }>(
        "SELECT account_id, public_key_b64 FROM device_credentials WHERE id = ?",
        credentialId,
      ),
    );
    return row ? { accountId: row.account_id, publicKeyB64: row.public_key_b64 } : null;
  }

  getAccountIdByPublicKey(publicKeyB64: string): string | null {
    return this.database.read(
      (sql) =>
        sql.get<{ account_id: string }>(
          "SELECT account_id FROM device_credentials WHERE public_key_b64 = ?",
          publicKeyB64,
        )?.account_id ?? null,
    );
  }

  revokeCredential(credentialId: string): boolean {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const result = sql.run(
        "UPDATE device_credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        nowIso,
        credentialId,
      );
      return result.changes > 0;
    });
  }

  /** An invitation carries its issuer's authority, so it dies when the issuer loses it. */
  requireIssuerMayGrant(issuerId: string, granted: readonly DaemonPermission[]): void {
    const issuer = this.database.read((sql) =>
      sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = ?`, issuerId),
    );
    const held = issuer && issuer.revoked_at === null ? resolveAccountPermissions(issuer) : [];
    if (
      !held.includes("access.manage") ||
      !granted.every((permission) => held.includes(permission))
    ) {
      throw new InviteRollbackError(
        "invalid_invite",
        "Invite issuer is no longer authorized to grant this access",
      );
    }
  }

  /** Whether the token is a person's invitation, used or not. */
  isInvitationToken(token: string): boolean {
    return this.database.read(
      (sql) =>
        sql.get("SELECT id FROM pairing_invitations WHERE token_hash = ?", sha256Hex(token)) !==
        undefined,
    );
  }

  /** Creates a service account that one key signs in to. Returns its ID. */
  createServiceAccount(input: {
    label: string;
    permissions: readonly DaemonPermission[];
    publicKeyB64: string;
    clientType: string;
  }): string {
    const { label, permissions, publicKeyB64, clientType } = input;
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const account = this.insertAccountInTx(sql, {
        service: true,
        label,
        permissions,
        metadata: {},
        nowIso,
      });
      this.upsertDeviceCredentialInTx(sql, {
        accountId: account.id,
        alg: "ed25519",
        publicKeyB64,
        label,
        clientType,
        nowIso,
        allowReassignAccount: false,
        expiry: "clear",
      });
      return account.id;
    });
  }

  createInvitation(input: {
    createdByAccountId: string;
    targetKind: AccessInvitationTargetKind;
    targetAccountId?: string;
    targetLabel?: string;
    targetPermissions?: readonly DaemonPermission[];
    expiresInMs: number;
  }): { invitation: AccessInvitationSummary; token: string } {
    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + input.expiresInMs).toISOString();
    const id = `inv_${this.randomBytes(8).toString("hex")}`;
    const token = `paseo_inv_${this.randomBytes(24).toString("base64url")}`;
    const tokenHash = sha256Hex(token);

    return this.database.write((sql) => {
      let targetAccountId: string | null = null;
      let targetLabel: string | null = null;
      let targetPermissionsJson: string | null = null;

      if (input.targetKind === "existing_account") {
        if (!input.targetAccountId) {
          throw new AccessError(
            "invalid_input",
            "targetAccountId is required for existing_account invites",
          );
        }
        const targetAccount = sql.get<AccountRow>(
          `${SELECT_ACCOUNTS} WHERE id = ?`,
          input.targetAccountId,
        );
        if (!targetAccount) {
          throw new AccessError("account_not_found", "Target account not found");
        }
        if (targetAccount.revoked_at !== null) {
          throw new AccessError("account_revoked", "Target account is revoked");
        }
        targetAccountId = targetAccount.id;
        targetLabel = input.targetLabel?.trim() || targetAccount.label;
      } else {
        const trimmedLabel = input.targetLabel?.trim() ?? "";
        if (!trimmedLabel) {
          throw new AccessError("invalid_input", "targetLabel is required for new_account invites");
        }
        const permissions = input.targetPermissions ? [...new Set(input.targetPermissions)] : [];
        if (permissions.length === 0) {
          throw new AccessError(
            "invalid_input",
            "targetPermissions is required for new_account invites",
          );
        }
        targetLabel = trimmedLabel;
        targetPermissionsJson = JSON.stringify(permissions);
      }

      sql.run(
        "INSERT INTO pairing_invitations (id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        id,
        tokenHash,
        input.targetKind,
        targetAccountId,
        targetLabel,
        targetPermissionsJson,
        expiresAt,
        input.createdByAccountId,
        nowIso,
      );

      const created = sql.get<InvitationRow>(
        "SELECT id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at " +
          "FROM pairing_invitations WHERE id = ?",
        id,
      );
      if (!created) {
        throw new Error("Failed to read inserted invite");
      }
      return {
        invitation: toInvitationSummary(created),
        token,
      };
    });
  }

  listInvitations(): AccessInvitationSummary[] {
    const nowIso = this.now().toISOString();
    return this.database.read((sql) => this.listPendingInvitationsInTx(sql, nowIso));
  }

  /**
   * Revokes an unconsumed invitation, expired or not. `authorizeExistingAccountTarget` runs for
   * the account an existing-account invitation points at, using the row this call is about to
   * revoke, so the check and the write cannot disagree about which invitation is meant.
   */
  revokeInvitation(
    invitationId: string,
    authorizeExistingAccountTarget: (accountId: string) => void,
  ): { revoked: boolean; targetAccountId: string | null } {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const row = sql.get<{
        target_kind: AccessInvitationTargetKind;
        target_account_id: string | null;
      }>(
        "SELECT target_kind, target_account_id FROM pairing_invitations WHERE id = ? AND consumed_at IS NULL",
        invitationId,
      );
      if (!row) {
        return { revoked: false, targetAccountId: null };
      }
      if (row.target_kind === "existing_account") {
        if (!row.target_account_id) {
          throw new Error(`Invite ${invitationId} targets an existing account but names none`);
        }
        authorizeExistingAccountTarget(row.target_account_id);
      }
      const result = sql.run(
        "UPDATE pairing_invitations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        nowIso,
        invitationId,
      );
      return {
        revoked: result.changes > 0,
        targetAccountId: result.changes > 0 ? row.target_account_id : null,
      };
    });
  }

  upsertExternalAccount(input: AccessAccountUpsertExternalInput): {
    account: AccessAccountEntry;
    created: boolean;
    labelChanged: boolean;
    permissionsChanged: boolean;
  } {
    const provider = input.provider.trim();
    const subject = input.subject.trim();
    const label = input.label.trim();
    const permissions = [...new Set(input.permissions)];
    if (!provider || !subject || !label || permissions.length === 0) {
      throw new AccessError(
        "invalid_input",
        "provider, subject, label, and at least one permission are required",
      );
    }
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const existing = sql.get<AccountRow>(
        `${SELECT_ACCOUNTS} WHERE external_provider = ? AND external_subject = ?`,
        provider,
        subject,
      );

      if (existing) {
        if (existing.id === "owner") {
          throw new AccessError(
            "invalid_input",
            "Built-in owner account cannot be linked as an external account",
          );
        }
        const wasRevoked = existing.revoked_at !== null;
        if (wasRevoked && input.allowReactivate !== true) {
          throw new AccessError("account_revoked", "Account is revoked");
        }
        const updated = this.applyAccountRowUpdateInTx(sql, existing, {
          label,
          service: input.service === undefined ? existing.service : Number(input.service),
          permissions,
          metadataPatch: input.metadata,
          reactivate: wasRevoked,
        });
        return {
          ...updated,
          created: false,
        };
      }

      const metadata = applyRecordPatch<JsonValue>({}, input.metadata ?? {});
      const inserted = this.insertAccountInTx(sql, {
        service: input.service === true,
        label,
        permissions,
        metadata,
        externalProvider: provider,
        externalSubject: subject,
        nowIso,
      });
      return {
        account: toManagerEntry(inserted, { permissions, metadata, credentials: [] }),
        created: true,
        labelChanged: false,
        permissionsChanged: false,
      };
    });
  }

  private insertAccountInTx(
    sql: WriteSql,
    input: {
      service: boolean;
      label: string;
      permissions: readonly DaemonPermission[];
      metadata: Record<string, JsonValue>;
      externalProvider?: string;
      externalSubject?: string;
      nowIso: string;
    },
  ): AccountRow {
    const newAccountId = `acc_${this.randomBytes(8).toString("hex")}`;
    sql.run(
      "INSERT INTO accounts (id, service, label, avatar_revision, permissions_json, metadata_json, external_provider, external_subject, created_at, revoked_at) " +
        "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)",
      newAccountId,
      input.service ? 1 : 0,
      input.label,
      JSON.stringify(input.permissions),
      JSON.stringify(input.metadata),
      input.externalProvider ?? null,
      input.externalSubject ?? null,
      input.nowIso,
    );
    const inserted = sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = ?`, newAccountId);
    if (!inserted) {
      throw new Error("Failed to read inserted account");
    }
    return inserted;
  }

  /**
   * The saved sign-in a device key holds. A removed one, signed out, expired or gone with its
   * account, is none: the device gets the answer a device without one gets.
   */
  resolveCredentialByPublicKey(
    publicKeyB64: string,
    refresh?: { label?: string | null; clientType?: string },
  ): ResolvedDeviceCredential | null {
    const now = this.now();
    const nowIso = now.toISOString();
    return this.database.write((sql) => {
      const credRow = sql.get<CredentialRow>(
        `${SELECT_CREDENTIALS} WHERE public_key_b64 = ?`,
        publicKeyB64,
      );
      if (!credRow || !isLiveCredential(credRow, now.getTime())) return null;
      const accountRow = sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = ?`, credRow.account_id);
      if (!accountRow || accountRow.revoked_at !== null) return null;
      const nextLabel = refresh?.label ?? credRow.label;
      const nextClientType = refresh?.clientType ?? credRow.client_type;
      const metadataChanged = nextLabel !== credRow.label || nextClientType !== credRow.client_type;
      if (metadataChanged) {
        sql.run(
          "UPDATE device_credentials SET last_used_at = ?, label = ?, client_type = ? WHERE id = ?",
          nowIso,
          nextLabel,
          nextClientType,
          credRow.id,
        );
        credRow.label = nextLabel;
        credRow.client_type = nextClientType;
      } else {
        sql.run("UPDATE device_credentials SET last_used_at = ? WHERE id = ?", nowIso, credRow.id);
      }
      credRow.last_used_at = nowIso;
      return {
        credential: toCredentialSummary(credRow),
        account: toResolvedAccount(accountRow),
        metadataChanged,
      };
    });
  }

  enrollPasswordDevice(input: {
    alg: "ed25519";
    publicKeyB64: string;
    label: string;
    clientType: string;
  }): UpsertedCredential & { account: ResolvedAccountRecord } {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const ownerRow = sql.get<AccountRow>(`${SELECT_ACCOUNTS} WHERE id = 'owner'`);
      if (!ownerRow || ownerRow.revoked_at !== null) {
        throw new AccessError("account_revoked", "Owner account is unavailable");
      }
      const { credential, created, replaced } = this.upsertDeviceCredentialInTx(sql, {
        accountId: "owner",
        alg: input.alg,
        publicKeyB64: input.publicKeyB64,
        label: input.label,
        clientType: input.clientType,
        nowIso,
        allowReassignAccount: true,
        expiry: "clear",
      });
      return { account: toResolvedAccount(ownerRow), credential, created, replaced };
    });
  }

  getAccountByExternalIdentity(provider: string, subject: string): ResolvedAccountRecord | null {
    const row = this.database.read((sql) =>
      sql.get<AccountRow>(
        `${SELECT_ACCOUNTS} WHERE external_provider = ? AND external_subject = ?`,
        provider.trim(),
        subject.trim(),
      ),
    );
    return row ? toResolvedAccount(row) : null;
  }

  isCredentialActive(credentialId: string): boolean {
    const row = this.database.read((sql) =>
      sql.get<CredentialRow>(`${SELECT_CREDENTIALS} WHERE id = ?`, credentialId),
    );
    return row !== undefined && isLiveCredential(row, this.now().getTime());
  }

  peekInvitationByToken(token: string): {
    targetKind: AccessInvitationTargetKind;
    targetAccountId: string | null;
  } | null {
    const tokenHash = sha256Hex(token);
    const nowMs = this.now().getTime();
    const row = this.database.read((sql) =>
      sql.get<{
        target_kind: AccessInvitationTargetKind;
        target_account_id: string | null;
        consumed_at: string | null;
        expires_at: string;
      }>(
        "SELECT target_kind, target_account_id, consumed_at, expires_at FROM pairing_invitations WHERE token_hash = ?",
        tokenHash,
      ),
    );
    const eligibility = checkInvitationEligibility(row, nowMs);
    if (!eligibility.ok) return null;
    return {
      targetKind: eligibility.row.target_kind,
      targetAccountId: eligibility.row.target_account_id,
    };
  }

  redeemInvitation(input: {
    token: string;
    alg: "ed25519";
    publicKeyB64: string;
    label: string;
    clientType: string;
  }): InviteRedemptionResult {
    const tokenHash = sha256Hex(input.token);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    try {
      return this.database.write((sql) => {
        const invitationRow = sql.get<InvitationRow>(
          "SELECT id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at " +
            "FROM pairing_invitations WHERE token_hash = ?",
          tokenHash,
        );
        const eligibility = checkInvitationEligibility(invitationRow, nowMs);
        if (!eligibility.ok) {
          throw new InviteRollbackError(eligibility.reason, eligibility.message);
        }
        const invitation = eligibility.row;

        const consumed = sql.run(
          "UPDATE pairing_invitations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?",
          nowIso,
          invitation.id,
          nowIso,
        );
        if (consumed.changes !== 1) {
          throw new InviteRollbackError(SPENT_INVITE.reason, SPENT_INVITE.message);
        }

        let accountRow: AccountRow | undefined;
        let createdAccount = false;
        if (invitation.target_kind === "existing_account") {
          if (!invitation.target_account_id) {
            throw new InviteRollbackError("invalid_invite", "Invite target account is missing");
          }
          accountRow = sql.get<AccountRow>(
            `${SELECT_ACCOUNTS} WHERE id = ?`,
            invitation.target_account_id,
          );
          if (!accountRow) {
            throw new InviteRollbackError("invalid_invite", "Target account no longer exists");
          }
          if (accountRow.revoked_at !== null) {
            throw new InviteRollbackError("account_revoked", "Target account has been revoked");
          }
          this.requireIssuerMayGrant(
            invitation.created_by_account_id,
            resolveAccountPermissions(accountRow),
          );
        } else {
          const label = invitation.target_label?.trim() || "Collaborator";
          const permissions = parsePermissionsJson(invitation.target_permissions_json);
          if (permissions.length === 0) {
            throw new InviteRollbackError("invalid_invite", "Invite has no valid permissions");
          }
          this.requireIssuerMayGrant(invitation.created_by_account_id, permissions);
          accountRow = this.insertAccountInTx(sql, {
            service: false,
            label,
            permissions,
            metadata: {},
            nowIso,
          });
          createdAccount = true;
        }

        const { credential, replaced } = this.upsertDeviceCredentialInTx(sql, {
          accountId: accountRow.id,
          alg: input.alg,
          publicKeyB64: input.publicKeyB64,
          label: input.label,
          clientType: input.clientType,
          nowIso,
          allowReassignAccount: false,
          expiry: "clear",
        });

        return {
          kind: "redeemed",
          invitationId: invitation.id,
          createdAccount,
          account: toResolvedAccount(accountRow),
          credential,
          replaced,
        };
      });
    } catch (error) {
      if (error instanceof InviteRollbackError) {
        return {
          kind: "rejected",
          reason: error.reason,
          message: error.message,
        };
      }
      if (error instanceof AccessError && error.code === "device_key_conflict") {
        return { kind: "rejected", reason: "invalid_credential", message: error.message };
      }
      throw error;
    }
  }

  private listPendingInvitationsInTx(sql: ReadSql, nowIso: string): AccessInvitationSummary[] {
    return sql
      .all<InvitationRow>(
        "SELECT id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at " +
          "FROM pairing_invitations WHERE consumed_at IS NULL AND expires_at > ? ORDER BY created_at ASC",
        nowIso,
      )
      .map(toInvitationSummary);
  }

  private upsertDeviceCredentialInTx(
    sql: WriteSql,
    input: {
      accountId: string;
      alg: "ed25519";
      publicKeyB64: string;
      label: string | null;
      clientType: string;
      nowIso: string;
      allowReassignAccount: boolean;
      expiry: ExpiryOnEnroll;
    },
  ): UpsertedCredential {
    const existing = sql.get<CredentialRow>(
      `${SELECT_CREDENTIALS} WHERE public_key_b64 = ?`,
      input.publicKeyB64,
    );

    let replaced: ReplacedCredential | null = null;
    if (existing) {
      const isLive = isLiveCredential(existing, Date.parse(input.nowIso));
      // An expired sign-in keeps its row: signing the device out has to reach the connections
      // it already opened under this id.
      if (existing.revoked_at === null && existing.account_id === input.accountId) {
        // Staying expired means the row records no new use either.
        if (!isLive && input.expiry === "keep") {
          return { credential: toCredentialSummary(existing), created: false, replaced: null };
        }
        const keepsExpiry = isLive && input.expiry !== "clear";
        const nextLabel = input.label ?? existing.label;
        sql.run(
          "UPDATE device_credentials SET label = ?, client_type = ?, last_used_at = ?, expires_at = ? WHERE id = ?",
          nextLabel,
          input.clientType,
          input.nowIso,
          keepsExpiry ? existing.expires_at : null,
          existing.id,
        );
        return {
          credential: {
            ...toCredentialSummary(existing),
            label: nextLabel,
            clientType: input.clientType,
            lastUsedAt: input.nowIso,
          },
          // Renewing an expired sign-in stores one that works where none did.
          created: !isLive,
          replaced: null,
        };
      }
      if (isLive && !input.allowReassignAccount) {
        throw new AccessError(
          "device_key_conflict",
          "This device is already signed in to another account",
        );
      }
      // Replace a revoked or reassigned row cleanly under UNIQUE(public_key_b64).
      if (existing.revoked_at === null) {
        replaced = { credentialId: existing.id, accountId: existing.account_id };
      }
      sql.run("DELETE FROM device_credentials WHERE id = ?", existing.id);
    }

    const id = `cred_${this.randomBytes(8).toString("hex")}`;
    const insertLabel = input.label ?? input.clientType;
    sql.run(
      "INSERT INTO device_credentials (id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      id,
      input.accountId,
      input.alg,
      input.publicKeyB64,
      insertLabel,
      input.clientType,
      input.nowIso,
      input.nowIso,
    );

    return {
      credential: {
        id,
        accountId: input.accountId,
        alg: input.alg,
        publicKeyB64: input.publicKeyB64,
        label: insertLabel,
        clientType: input.clientType,
        createdAt: input.nowIso,
        lastUsedAt: input.nowIso,
        revokedAt: null,
      },
      created: true,
      replaced,
    };
  }
}
