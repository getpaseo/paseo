import type { DaemonPermission, KnownHelloRejectedReason } from "@getpaseo/protocol/messages";
import type { DaemonDatabase, WriteSql } from "../../database/index.js";
import { sha256Hex } from "./crypto.js";
import { AccessError } from "./errors.js";
import {
  InviteRollbackError,
  hasExpired,
  parsePermissionsJson,
  type AccessStore,
} from "./store.js";

/** A host that proves itself to this one with its signing key, and the account it acts as here. */
export interface HostPairing {
  id: string;
  serverId: string;
  signingKeyB64: string;
  accountId: string;
  label: string;
  pairedByTokenId: string | null;
  createdAt: string;
}

export interface HostPairingToken {
  id: string;
  name: string | null;
  /** What the host may do here. `null` waits for someone to choose, and `[]` grants nothing. */
  permissions: DaemonPermission[] | null;
  reusable: boolean;
  usesCount: number;
  /** `null` never expires. */
  expiresAt: string | null;
  createdByAccountId: string;
  createdAt: string;
}

export interface HostPeer {
  serverId: string;
  signingKeyB64: string;
  /** Defaults to the host's server ID. */
  label?: string;
}

/** `created` is false when the host was paired already. */
export interface HostEnrollment {
  pairing: HostPairing;
  created: boolean;
}

export type HostTokenRedemption =
  | ({ kind: "paired" } & HostEnrollment)
  | { kind: "rejected"; reason: KnownHelloRejectedReason; message: string };

interface PairingRow {
  id: string;
  peer_server_id: string;
  peer_signing_key_b64: string;
  account_id: string;
  label: string;
  paired_by_token_id: string | null;
  created_at: string;
}

interface TokenRow {
  seq: number;
  id: string;
  name: string | null;
  local_permissions_json: string | null;
  reusable: number;
  uses_count: number;
  expires_at: string | null;
  created_by_account_id: string;
  created_at: string;
  consumed_at: string | null;
  revoked_at: string | null;
}

const SELECT_PAIRINGS =
  "SELECT id, peer_server_id, peer_signing_key_b64, account_id, label, paired_by_token_id, created_at FROM host_pairings";

const SELECT_TOKENS =
  "SELECT seq, id, name, local_permissions_json, reusable, uses_count, expires_at, created_by_account_id, created_at, consumed_at, revoked_at FROM host_pairing_tokens";

const HOST_CLIENT_TYPE = "host";

function toPairing(row: PairingRow): HostPairing {
  return {
    id: row.id,
    serverId: row.peer_server_id,
    signingKeyB64: row.peer_signing_key_b64,
    accountId: row.account_id,
    label: row.label,
    pairedByTokenId: row.paired_by_token_id,
    createdAt: row.created_at,
  };
}

function toToken(row: Omit<TokenRow, "seq">): HostPairingToken {
  return {
    id: row.id,
    name: row.name,
    permissions:
      row.local_permissions_json === null ? null : parsePermissionsJson(row.local_permissions_json),
    reusable: row.reusable === 1,
    usesCount: row.uses_count,
    expiresAt: row.expires_at,
    createdByAccountId: row.created_by_account_id,
    createdAt: row.created_at,
  };
}

function expiryOf(now: Date, expiresInMs: number): string {
  const expiresAt = new Date(now.getTime() + expiresInMs);
  if (!(expiresAt > now)) {
    throw new AccessError("invalid_input", "expiresInMs must be a positive number");
  }
  return expiresAt.toISOString();
}

function requireUsableToken(row: TokenRow, nowMs: number): void {
  if (row.revoked_at !== null || row.consumed_at !== null) {
    throw new InviteRollbackError("invite_used", "Pairing token was already used or cancelled");
  }
  if (row.expires_at !== null && hasExpired(row.expires_at, nowMs)) {
    throw new InviteRollbackError("invite_expired", "Pairing token has expired");
  }
}

export interface HostPairingStoreOptions {
  database: DaemonDatabase;
  /** Keeps the account and key of each paired host. */
  accounts: AccessStore;
  now: () => Date;
  randomBytes: (size: number) => Buffer;
}

export class HostPairingStore {
  private readonly database: DaemonDatabase;
  private readonly accounts: AccessStore;
  private readonly now: () => Date;
  private readonly randomBytes: (size: number) => Buffer;

  constructor({ database, accounts, now, randomBytes }: HostPairingStoreOptions) {
    this.database = database;
    this.accounts = accounts;
    this.now = now;
    this.randomBytes = randomBytes;
    accounts.onAccountRevokedInTx((sql, revoked) => this.forgetAccountInTx(sql, revoked));
  }

  byServerId(serverId: string): HostPairing | null {
    return this.findPairing("peer_server_id", serverId);
  }

  byAccount(accountId: string): HostPairing | null {
    return this.findPairing("account_id", accountId);
  }

  bySigningKey(signingKeyB64: string): HostPairing | null {
    return this.findPairing("peer_signing_key_b64", signingKeyB64);
  }

  private findPairing(
    column: "peer_server_id" | "peer_signing_key_b64" | "account_id",
    value: string,
  ): HostPairing | null {
    const row = this.database.read((sql) =>
      sql.get<PairingRow>(`${SELECT_PAIRINGS} WHERE ${column} = ?`, value),
    );
    return row ? toPairing(row) : null;
  }

  enroll(peer: HostPeer & { permissions: readonly DaemonPermission[] }): HostEnrollment {
    return this.database.write(
      (sql) => this.findPaired(peer) ?? this.insertPairingInTx(sql, { ...peer, tokenId: null }),
    );
  }

  /** An account takes its pairing with it, and the tokens it issued. */
  private forgetAccountInTx(
    sql: WriteSql,
    { accountId, nowIso }: { accountId: string; nowIso: string },
  ): void {
    sql.run(
      "UPDATE host_pairing_tokens SET revoked_at = ? WHERE created_by_account_id = ? AND revoked_at IS NULL",
      nowIso,
      accountId,
    );
    const pairing = this.byAccount(accountId);
    if (!pairing) return;
    sql.run(
      "INSERT INTO host_removals (peer_signing_key_b64, last_token_seq) " +
        "SELECT ?, COALESCE(MAX(seq), 0) FROM host_pairing_tokens WHERE true " +
        "ON CONFLICT (peer_signing_key_b64) DO UPDATE SET last_token_seq = excluded.last_token_seq",
      pairing.signingKeyB64,
    );
    sql.run("DELETE FROM host_pairings WHERE id = ?", pairing.id);
  }

  /** The pairing goes with its account. Returns the account, or `null` when nothing was paired. */
  remove(serverId: string): string | null {
    return this.database.write(() => {
      const pairing = this.byServerId(serverId);
      if (!pairing) return null;
      this.accounts.revokeAccount(pairing.accountId);
      return pairing.accountId;
    });
  }

  createToken(input: {
    name: string | null;
    permissions: readonly DaemonPermission[] | null;
    reusable: boolean;
    expiresInMs: number | null;
    createdByAccountId: string;
  }): { pairingToken: HostPairingToken; token: string } {
    const now = this.now();
    const token = `paseo_pair_${this.randomBytes(24).toString("base64url")}`;
    const row: Omit<TokenRow, "seq"> = {
      id: `pair_${this.randomBytes(8).toString("hex")}`,
      name: input.name,
      local_permissions_json:
        input.permissions === null ? null : JSON.stringify([...new Set(input.permissions)]),
      reusable: input.reusable ? 1 : 0,
      uses_count: 0,
      expires_at: input.expiresInMs === null ? null : expiryOf(now, input.expiresInMs),
      created_by_account_id: input.createdByAccountId,
      created_at: now.toISOString(),
      consumed_at: null,
      revoked_at: null,
    };
    this.database.write((sql) =>
      sql.run(
        "INSERT INTO host_pairing_tokens (id, token_hash, name, local_permissions_json, reusable, expires_at, created_by_account_id, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        row.id,
        sha256Hex(token),
        row.name,
        row.local_permissions_json,
        row.reusable,
        row.expires_at,
        row.created_by_account_id,
        row.created_at,
      ),
    );
    return { pairingToken: toToken(row), token };
  }

  /** The tokens a host can still pair with. */
  listTokens(): HostPairingToken[] {
    const nowMs = this.now().getTime();
    return this.database
      .read((sql) =>
        sql.all<TokenRow>(
          `${SELECT_TOKENS} WHERE consumed_at IS NULL AND revoked_at IS NULL ORDER BY seq`,
        ),
      )
      .filter((row) => row.expires_at === null || !hasExpired(row.expires_at, nowMs))
      .map(toToken);
  }

  revokeToken(tokenId: string): boolean {
    const nowIso = this.now().toISOString();
    return this.database.write(
      (sql) =>
        sql.run(
          "UPDATE host_pairing_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND consumed_at IS NULL",
          nowIso,
          tokenId,
        ).changes > 0,
    );
  }

  redeemToken(input: HostPeer & { token: string }): HostTokenRedemption {
    try {
      return this.database.write((sql) => ({
        kind: "paired",
        ...this.redeemTokenInTx(sql, input),
      }));
    } catch (error) {
      if (error instanceof InviteRollbackError) {
        return { kind: "rejected", reason: error.reason, message: error.message };
      }
      if (error instanceof AccessError) {
        return { kind: "rejected", reason: "invalid_credential", message: error.message };
      }
      throw error;
    }
  }

  private redeemTokenInTx(
    sql: WriteSql,
    { token, ...peer }: HostPeer & { token: string },
  ): HostEnrollment {
    const row = sql.get<TokenRow>(`${SELECT_TOKENS} WHERE token_hash = ?`, sha256Hex(token));
    if (!row) {
      throw this.accounts.isInvitationToken(token)
        ? new InviteRollbackError("wrong_invite_kind", "This invite is for a person, not a host")
        : new InviteRollbackError("invalid_invite", "Pairing token is invalid");
    }
    // The answer to a first try can be lost, so the same host may ask again.
    const paired = this.findPaired(peer);
    if (paired) return paired;

    // A removed host redials with the token it was paired by. That must not let it back in, and it
    // must hear that it was removed, not that its token is spent. Times cannot tell which came
    // first, as a clock can move back.
    const removed = sql.get(
      "SELECT 1 FROM host_removals WHERE peer_signing_key_b64 = ? AND last_token_seq >= ?",
      peer.signingKeyB64,
      row.seq,
    );
    if (removed) {
      throw new InviteRollbackError(
        "credential_revoked",
        "This host was removed after the pairing token was created",
      );
    }
    requireUsableToken(row, this.now().getTime());
    const { permissions } = toToken(row);
    if (permissions === null) {
      throw new InviteRollbackError("auth_required", "Nobody has chosen this host's access yet");
    }
    this.accounts.requireIssuerMayGrant(row.created_by_account_id, permissions);
    const enrollment = this.insertPairingInTx(sql, {
      ...peer,
      permissions,
      tokenId: row.id,
    });
    sql.run(
      "UPDATE host_pairing_tokens SET uses_count = uses_count + 1, consumed_at = ? WHERE id = ?",
      row.reusable === 1 ? null : this.now().toISOString(),
      row.id,
    );
    return enrollment;
  }

  /** The same host under the same key. Either one without the other belongs to another host. */
  private findPaired(peer: HostPeer): HostEnrollment | null {
    const pairing = this.byServerId(peer.serverId) ?? this.bySigningKey(peer.signingKeyB64);
    if (!pairing) return null;
    if (pairing.serverId !== peer.serverId || pairing.signingKeyB64 !== peer.signingKeyB64) {
      throw new AccessError(
        "host_pairing_conflict",
        `${pairing.label} is already paired under this server ID or key. Remove it first.`,
      );
    }
    return { pairing, created: false };
  }

  private insertPairingInTx(
    sql: WriteSql,
    peer: HostPeer & { permissions: readonly DaemonPermission[]; tokenId: string | null },
  ): HostEnrollment {
    const label = peer.label?.trim() || peer.serverId;
    // A revoked account stays in the table, so a host that comes back gets a new one.
    const accountId = this.accounts.createServiceAccount({
      label,
      permissions: [...new Set(peer.permissions)],
      publicKeyB64: peer.signingKeyB64,
      clientType: HOST_CLIENT_TYPE,
    });
    const row: PairingRow = {
      id: `hpair_${this.randomBytes(8).toString("hex")}`,
      peer_server_id: peer.serverId,
      peer_signing_key_b64: peer.signingKeyB64,
      account_id: accountId,
      label,
      paired_by_token_id: peer.tokenId,
      created_at: this.now().toISOString(),
    };
    sql.run(
      "INSERT INTO host_pairings (id, peer_server_id, peer_signing_key_b64, account_id, label, paired_by_token_id, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      row.id,
      row.peer_server_id,
      row.peer_signing_key_b64,
      row.account_id,
      row.label,
      row.paired_by_token_id,
      row.created_at,
    );
    return { pairing: toPairing(row), created: true };
  }
}
