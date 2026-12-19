import type {
  AccessAccountEntry,
  AccessAccountKind,
  AccessAccountSummary,
  AccessCredentialSummary,
  AccessInvitationSummary,
  AccessInvitationTargetKind,
  AccessMode,
  AccessPolicy,
  DaemonPermission,
  KnownHelloRejectedReason,
} from "@getpaseo/protocol/messages";
import { isDaemonPermission, OWNER_PERMISSIONS } from "../../authorization/index.js";
import type { DaemonDatabase, ReadSql, WriteSql } from "../../database/index.js";
import { sha256Hex } from "./crypto.js";
import { AccessError } from "./errors.js";

interface PolicyRow {
  mode: AccessMode;
  relay_requires_auth: number;
  updated_at: string;
}

interface AccountRow {
  id: string;
  kind: AccessAccountKind;
  label: string;
  avatar_revision: string | null;
  permissions_json: string;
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

export interface ResolvedAccountRecord {
  id: string;
  kind: AccessAccountKind;
  label: string;
  avatarRevision: string | null;
  permissions: DaemonPermission[];
  createdAt: string;
  revokedAt: string | null;
}

export interface ResolvedDeviceCredential {
  credential: AccessCredentialSummary;
  account: ResolvedAccountRecord;
}

export type InviteRedemptionResult =
  | {
      kind: "redeemed";
      account: ResolvedAccountRecord;
      credential: AccessCredentialSummary;
    }
  | {
      kind: "rejected";
      reason: KnownHelloRejectedReason;
      message: string;
    };

function parsePermissionsJson(raw: string | null): DaemonPermission[] {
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

function resolveAccountPermissions(row: AccountRow): DaemonPermission[] {
  // Built-in owner always resolves live OWNER_PERMISSIONS in code.
  if (row.id === "owner") {
    return [...OWNER_PERMISSIONS];
  }
  return parsePermissionsJson(row.permissions_json);
}

function toResolvedAccount(row: AccountRow): ResolvedAccountRecord {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    avatarRevision: row.avatar_revision,
    permissions: resolveAccountPermissions(row),
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

function toAccountSummary(row: AccountRow): AccessAccountSummary {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    avatarRevision: row.avatar_revision,
  };
}

/**
 * The directory entry a caller without access.manage sees: no permissions or dates, and devices
 * only on the caller's own account.
 */
export function toPublicAccountEntry(
  account: Pick<AccessAccountEntry, "id" | "kind" | "label" | "avatarRevision" | "credentials">,
  selfAccountId: string | undefined,
): AccessAccountEntry {
  const entry: AccessAccountEntry = {
    id: account.id,
    kind: account.kind,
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
    relayRequiresAuth: row.relay_requires_auth === 1,
    updatedAt: row.updated_at,
  };
}

/** An invitation carries its issuer's authority, so it dies when the issuer loses it. */
function requireIssuerMayGrant(
  issuer: AccountRow | undefined,
  granted: readonly DaemonPermission[],
): void {
  const held = issuer && issuer.revoked_at === null ? resolveAccountPermissions(issuer) : [];
  if (
    !held.includes("access.manage") ||
    !granted.every((permission) => held.includes(permission))
  ) {
    throw new InviteRollbackError(
      "invalid_invite",
      "Invitation issuer is no longer authorized to grant this access",
    );
  }
}

class InviteRollbackError extends Error {
  constructor(
    readonly reason: KnownHelloRejectedReason,
    message: string,
  ) {
    super(message);
  }
}

export class AccessStore {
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
        "INSERT OR IGNORE INTO accounts (id, kind, label, avatar_revision, permissions_json, created_at, revoked_at) VALUES ('owner', 'owner', 'Owner', NULL, ?, ?, NULL)",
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
        return { mode: "open", relayRequiresAuth: false, updatedAt: this.now().toISOString() };
      }
      return toPolicy(row);
    });
  }

  getAccount(accountId: string): ResolvedAccountRecord | null {
    return this.database.read((sql) => {
      const row = sql.get<AccountRow>(
        "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ?",
        accountId,
      );
      return row ? toResolvedAccount(row) : null;
    });
  }

  getActiveAccountSummary(accountId: string): AccessAccountSummary | null {
    return this.database.read((sql) => {
      const row = sql.get<AccountRow>(
        "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ? AND revoked_at IS NULL",
        accountId,
      );
      return row ? toAccountSummary(row) : null;
    });
  }

  setPolicy(input: {
    mode?: AccessMode;
    relayRequiresAuth?: boolean;
    enrollCallerDevice?: {
      accountId: string;
      alg: "ed25519";
      publicKeyB64: string;
      label: string;
      clientType: string;
    };
  }): {
    previousPolicy: AccessPolicy;
    policy: AccessPolicy;
    enrolledCredential: AccessCredentialSummary | null;
  } {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const currentRow = sql.get<PolicyRow>(
        "SELECT mode, relay_requires_auth, updated_at FROM access_policy WHERE id = 1",
      );
      const previousPolicy = currentRow
        ? toPolicy(currentRow)
        : { mode: "open" as const, relayRequiresAuth: false, updatedAt: nowIso };
      const nextMode = input.mode ?? previousPolicy.mode;
      const nextRelayRequiresAuth = input.relayRequiresAuth ?? previousPolicy.relayRequiresAuth;

      sql.run(
        "INSERT INTO access_policy (id, mode, relay_requires_auth, updated_at) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, relay_requires_auth = excluded.relay_requires_auth, updated_at = excluded.updated_at",
        nextMode,
        nextRelayRequiresAuth ? 1 : 0,
        nowIso,
      );

      let enrolledCredential: AccessCredentialSummary | null = null;
      if (input.enrollCallerDevice) {
        const account = sql.get<AccountRow>(
          "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ? AND revoked_at IS NULL",
          input.enrollCallerDevice.accountId,
        );
        if (!account) {
          throw new AccessError("account_revoked", "Account is revoked or missing");
        }
        enrolledCredential = this.upsertDeviceCredentialInTx(sql, {
          accountId: account.id,
          alg: input.enrollCallerDevice.alg,
          publicKeyB64: input.enrollCallerDevice.publicKeyB64,
          label: input.enrollCallerDevice.label,
          clientType: input.enrollCallerDevice.clientType,
          nowIso,
          allowReassignAccount: false,
        });
      }

      return {
        previousPolicy,
        policy: {
          mode: nextMode,
          relayRequiresAuth: nextRelayRequiresAuth,
          updatedAt: nowIso,
        },
        enrolledCredential,
      };
    });
  }

  listAccounts(options: { includeSensitive: boolean; selfAccountId: string | undefined }): {
    accounts: AccessAccountEntry[];
    invitations?: AccessInvitationSummary[];
  } {
    const nowIso = this.now().toISOString();
    return this.database.read((sql) => {
      const accountRows = sql.all<AccountRow>(
        "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at " +
          "FROM accounts WHERE revoked_at IS NULL ORDER BY CASE WHEN id = 'owner' THEN 0 ELSE 1 END, created_at ASC",
      );

      const credentialRows = sql.all<CredentialRow>(
        "SELECT id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at " +
          "FROM device_credentials WHERE revoked_at IS NULL ORDER BY created_at ASC",
      );
      const credentialsByAccount = new Map<string, AccessCredentialSummary[]>();
      for (const row of credentialRows) {
        const list = credentialsByAccount.get(row.account_id) ?? [];
        list.push(toCredentialSummary(row));
        credentialsByAccount.set(row.account_id, list);
      }

      if (!options.includeSensitive) {
        return {
          accounts: accountRows.map((row) =>
            toPublicAccountEntry(
              {
                id: row.id,
                kind: row.kind,
                label: row.label,
                avatarRevision: row.avatar_revision,
                credentials: credentialsByAccount.get(row.id) ?? [],
              },
              options.selfAccountId,
            ),
          ),
        };
      }

      const accounts: AccessAccountEntry[] = accountRows.map((row) => ({
        id: row.id,
        kind: row.kind,
        label: row.label,
        avatarRevision: row.avatar_revision,
        permissions: resolveAccountPermissions(row),
        createdAt: row.created_at,
        credentials: credentialsByAccount.get(row.id) ?? [],
      }));

      const invitations = this.listPendingInvitationsInTx(sql, nowIso);
      return { accounts, invitations };
    });
  }

  updateAccount(input: {
    targetAccountId: string;
    label?: string;
    permissions?: readonly DaemonPermission[];
  }): { account: AccessAccountEntry; permissionsChanged: boolean } {
    return this.database.write((sql) => {
      const existing = sql.get<AccountRow>(
        "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ?",
        input.targetAccountId,
      );
      if (!existing) {
        throw new AccessError("account_not_found", "Account not found");
      }
      if (existing.revoked_at !== null) {
        throw new AccessError("account_revoked", "Account is revoked");
      }
      if (existing.id === "owner" && input.permissions !== undefined) {
        throw new AccessError(
          "invalid_input",
          "Built-in owner account permissions cannot be changed",
        );
      }

      const nextLabel = input.label !== undefined ? input.label.trim() : existing.label;
      if (nextLabel.length === 0) {
        throw new AccessError("invalid_input", "Account label cannot be empty");
      }
      let nextPermissions: DaemonPermission[];
      if (existing.id === "owner") {
        nextPermissions = [...OWNER_PERMISSIONS];
      } else if (input.permissions !== undefined) {
        nextPermissions = [...new Set(input.permissions)];
      } else {
        nextPermissions = resolveAccountPermissions(existing);
      }

      const previousPermissions = resolveAccountPermissions(existing);
      const permissionsChanged =
        input.permissions !== undefined &&
        (previousPermissions.length !== nextPermissions.length ||
          previousPermissions.some((perm, idx) => perm !== nextPermissions[idx]));

      sql.run(
        "UPDATE accounts SET label = ?, permissions_json = ? WHERE id = ?",
        nextLabel,
        JSON.stringify(nextPermissions),
        existing.id,
      );

      const credentials = sql
        .all<CredentialRow>(
          "SELECT id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at " +
            "FROM device_credentials WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at ASC",
          existing.id,
        )
        .map(toCredentialSummary);

      return {
        account: {
          id: existing.id,
          kind: existing.kind,
          label: nextLabel,
          avatarRevision: existing.avatar_revision,
          permissions: nextPermissions,
          createdAt: existing.created_at,
          credentials,
        },
        permissionsChanged,
      };
    });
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
      return true;
    });
  }

  getCredentialAccountId(credentialId: string): string | null {
    return this.database.read(
      (sql) =>
        sql.get<{ account_id: string }>(
          "SELECT account_id FROM device_credentials WHERE id = ?",
          credentialId,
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
            "targetAccountId is required for existing_account invitations",
          );
        }
        const targetAccount = sql.get<AccountRow>(
          "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ?",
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
          throw new AccessError(
            "invalid_input",
            "targetLabel is required for new_account invitations",
          );
        }
        const permissions = input.targetPermissions ? [...new Set(input.targetPermissions)] : [];
        if (permissions.length === 0) {
          throw new AccessError(
            "invalid_input",
            "targetPermissions is required for new_account invitations",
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
        throw new Error("Failed to read inserted invitation");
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
  ): boolean {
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
        return false;
      }
      if (row.target_kind === "existing_account") {
        if (!row.target_account_id) {
          throw new Error(`Invitation ${invitationId} targets an existing account but names none`);
        }
        authorizeExistingAccountTarget(row.target_account_id);
      }
      const result = sql.run(
        "UPDATE pairing_invitations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        nowIso,
        invitationId,
      );
      return result.changes > 0;
    });
  }

  resolveCredentialByPublicKey(publicKeyB64: string): ResolvedDeviceCredential | null {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const credRow = sql.get<CredentialRow>(
        "SELECT id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at " +
          "FROM device_credentials WHERE public_key_b64 = ?",
        publicKeyB64,
      );
      if (!credRow) return null;
      const accountRow = sql.get<AccountRow>(
        "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at " +
          "FROM accounts WHERE id = ?",
        credRow.account_id,
      );
      if (!accountRow) return null;
      if (credRow.revoked_at === null && accountRow.revoked_at === null) {
        sql.run("UPDATE device_credentials SET last_used_at = ? WHERE id = ?", nowIso, credRow.id);
        credRow.last_used_at = nowIso;
      }
      return {
        credential: toCredentialSummary(credRow),
        account: toResolvedAccount(accountRow),
      };
    });
  }

  enrollPasswordDevice(input: {
    alg: "ed25519";
    publicKeyB64: string;
    label: string;
    clientType: string;
  }): { account: ResolvedAccountRecord; credential: AccessCredentialSummary } {
    const nowIso = this.now().toISOString();
    return this.database.write((sql) => {
      const ownerRow = sql.get<AccountRow>(
        "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = 'owner'",
      );
      if (!ownerRow || ownerRow.revoked_at !== null) {
        throw new AccessError("account_revoked", "Owner account is unavailable");
      }
      const credential = this.upsertDeviceCredentialInTx(sql, {
        accountId: "owner",
        alg: input.alg,
        publicKeyB64: input.publicKeyB64,
        label: input.label,
        clientType: input.clientType,
        nowIso,
        allowReassignAccount: true,
      });
      return {
        account: toResolvedAccount(ownerRow),
        credential,
      };
    });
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
        const invitation = sql.get<InvitationRow>(
          "SELECT id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at " +
            "FROM pairing_invitations WHERE token_hash = ?",
          tokenHash,
        );
        if (!invitation || invitation.consumed_at !== null) {
          throw new InviteRollbackError("invalid_invite", "Invitation is invalid or already used");
        }
        const expiresAtMs = Date.parse(invitation.expires_at);
        if (Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs) {
          throw new InviteRollbackError("invite_expired", "Invitation has expired");
        }

        const consumed = sql.run(
          "UPDATE pairing_invitations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?",
          nowIso,
          invitation.id,
          nowIso,
        );
        if (consumed.changes !== 1) {
          throw new InviteRollbackError("invalid_invite", "Invitation is invalid or already used");
        }

        const issuer = sql.get<AccountRow>(
          "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ?",
          invitation.created_by_account_id,
        );

        let accountRow: AccountRow | undefined;
        if (invitation.target_kind === "existing_account") {
          if (!invitation.target_account_id) {
            throw new InviteRollbackError("invalid_invite", "Invitation target account is missing");
          }
          accountRow = sql.get<AccountRow>(
            "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ?",
            invitation.target_account_id,
          );
          if (!accountRow) {
            throw new InviteRollbackError("invalid_invite", "Target account no longer exists");
          }
          if (accountRow.revoked_at !== null) {
            throw new InviteRollbackError("account_revoked", "Target account has been revoked");
          }
          requireIssuerMayGrant(issuer, resolveAccountPermissions(accountRow));
        } else {
          const newAccountId = `acc_${this.randomBytes(8).toString("hex")}`;
          const label = invitation.target_label?.trim() || "Collaborator";
          const permissions = parsePermissionsJson(invitation.target_permissions_json);
          if (permissions.length === 0) {
            throw new InviteRollbackError("invalid_invite", "Invitation has no valid permissions");
          }
          requireIssuerMayGrant(issuer, permissions);
          sql.run(
            "INSERT INTO accounts (id, kind, label, avatar_revision, permissions_json, created_at, revoked_at) VALUES (?, 'user', ?, NULL, ?, ?, NULL)",
            newAccountId,
            label,
            JSON.stringify(permissions),
            nowIso,
          );
          accountRow = sql.get<AccountRow>(
            "SELECT id, kind, label, avatar_revision, permissions_json, created_at, revoked_at FROM accounts WHERE id = ?",
            newAccountId,
          );
          if (!accountRow) {
            throw new Error("Failed to read created account");
          }
        }

        const credential = this.upsertDeviceCredentialInTx(sql, {
          accountId: accountRow.id,
          alg: input.alg,
          publicKeyB64: input.publicKeyB64,
          label: input.label,
          clientType: input.clientType,
          nowIso,
          allowReassignAccount: false,
        });

        return {
          kind: "redeemed",
          account: toResolvedAccount(accountRow),
          credential,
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
      label: string;
      clientType: string;
      nowIso: string;
      allowReassignAccount: boolean;
    },
  ): AccessCredentialSummary {
    const existing = sql.get<CredentialRow>(
      "SELECT id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at " +
        "FROM device_credentials WHERE public_key_b64 = ?",
      input.publicKeyB64,
    );

    if (existing) {
      if (existing.revoked_at === null && existing.account_id === input.accountId) {
        sql.run(
          "UPDATE device_credentials SET label = ?, client_type = ?, last_used_at = ? WHERE id = ?",
          input.label,
          input.clientType,
          input.nowIso,
          existing.id,
        );
        return {
          ...toCredentialSummary(existing),
          label: input.label,
          clientType: input.clientType,
          lastUsedAt: input.nowIso,
        };
      }
      if (
        existing.revoked_at === null &&
        existing.account_id !== input.accountId &&
        !input.allowReassignAccount
      ) {
        throw new AccessError(
          "device_key_conflict",
          "Device key is already registered to another account",
        );
      }
      // Replace revoked or reassigned credential row cleanly under UNIQUE(public_key_b64).
      sql.run("DELETE FROM device_credentials WHERE id = ?", existing.id);
    }

    const id = `cred_${this.randomBytes(8).toString("hex")}`;
    sql.run(
      "INSERT INTO device_credentials (id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      id,
      input.accountId,
      input.alg,
      input.publicKeyB64,
      input.label,
      input.clientType,
      input.nowIso,
      input.nowIso,
    );

    return {
      id,
      accountId: input.accountId,
      alg: input.alg,
      publicKeyB64: input.publicKeyB64,
      label: input.label,
      clientType: input.clientType,
      createdAt: input.nowIso,
      lastUsedAt: input.nowIso,
      revokedAt: null,
    };
  }
}
