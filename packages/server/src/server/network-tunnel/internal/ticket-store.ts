import { randomBytes } from "node:crypto";
import type { DaemonPermission } from "../../authorization/index.js";

export const DEFAULT_TUNNEL_TICKET_TTL_MS = 30_000;
export const DEFAULT_MAX_TUNNEL_TICKETS = 1024;

/**
 * How the issuer was admitted. A tunnel keeps it for as long as it lives, so a revocation can
 * find the tunnel after the session that issued its ticket is gone.
 */
export interface TunnelAdmission {
  credentialId: string | null;
  /** Admitted by an open policy, with no credential. */
  unprotected: boolean;
  viaRelay: boolean;
}

/**
 * What a session's uncredentialed admission becomes once the session holds a device credential:
 * the credential now answers for it, so revoking the credential reaches it.
 */
export function admissionBoundToCredential(
  admission: TunnelAdmission,
  credentialId: string,
): TunnelAdmission {
  return { ...admission, credentialId, unprotected: false };
}

/**
 * What a session's open-mode admission becomes once it sets the first host password: it now stands
 * on that password, so policy changes that revoke unprotected tunnels leave it alone.
 */
export function admissionProtectedByPassword(admission: TunnelAdmission): TunnelAdmission {
  return { ...admission, unprotected: false };
}

export interface TunnelTicketIdentity {
  principalId: string;
  permissions: readonly DaemonPermission[];
  sessionId?: string;
  admission?: TunnelAdmission;
}

export interface TunnelHolder {
  sessionId: string | null;
  admission: TunnelAdmission | null;
}

export interface IssuedTunnelTicket {
  ticket: string;
  expiresAtMs: number;
}

interface StoredTunnelTicket extends TunnelTicketIdentity {
  expiresAtMs: number;
}

export interface NetworkTunnelTicketStoreOptions {
  ttlMs?: number;
  maxTickets?: number;
  clock?: () => number;
  generateToken?: () => string;
}

export class NetworkTunnelTicketStore {
  private readonly tickets = new Map<string, StoredTunnelTicket>();
  private readonly ttlMs: number;
  private readonly maxTickets: number;
  private readonly clock: () => number;
  private readonly generateToken: () => string;

  constructor(options: NetworkTunnelTicketStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TUNNEL_TICKET_TTL_MS;
    this.maxTickets = options.maxTickets ?? DEFAULT_MAX_TUNNEL_TICKETS;
    this.clock = options.clock ?? Date.now;
    this.generateToken = options.generateToken ?? (() => randomBytes(32).toString("base64url"));
  }

  get size(): number {
    return this.tickets.size;
  }

  issue(identity: TunnelTicketIdentity): IssuedTunnelTicket {
    const now = this.clock();
    this.purgeExpired(now);
    while (this.tickets.size >= this.maxTickets) {
      const oldestKey = this.tickets.keys().next().value;
      if (oldestKey === undefined) break;
      this.tickets.delete(oldestKey);
    }

    const ticket = this.generateToken();
    const expiresAtMs = now + this.ttlMs;
    this.tickets.set(ticket, {
      principalId: identity.principalId,
      permissions: [...identity.permissions],
      ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
      ...(identity.admission ? { admission: identity.admission } : {}),
      expiresAtMs,
    });
    return { ticket, expiresAtMs };
  }

  redeem(ticket: string): TunnelTicketIdentity | null {
    const stored = this.tickets.get(ticket);
    if (!stored) return null;
    // Single-use: always delete immediately upon lookup.
    this.tickets.delete(ticket);
    if (this.clock() >= stored.expiresAtMs) {
      return null;
    }
    return {
      principalId: stored.principalId,
      permissions: stored.permissions,
      ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
      ...(stored.admission ? { admission: stored.admission } : {}),
    };
  }

  revokePrincipal(principalId: string): void {
    for (const [ticket, stored] of this.tickets) {
      if (stored.principalId === principalId) {
        this.tickets.delete(ticket);
      }
    }
  }

  revokeSession(sessionId: string): void {
    for (const [ticket, stored] of this.tickets) {
      if (stored.sessionId === sessionId) {
        this.tickets.delete(ticket);
      }
    }
  }

  bindSessionToCredential(sessionId: string, credentialId: string): void {
    for (const stored of this.tickets.values()) {
      if (
        stored.sessionId === sessionId &&
        stored.admission &&
        stored.admission.credentialId === null
      ) {
        stored.admission = admissionBoundToCredential(stored.admission, credentialId);
      }
    }
  }

  markSessionProtectedByPassword(sessionId: string): void {
    for (const stored of this.tickets.values()) {
      if (stored.sessionId === sessionId && stored.admission?.unprotected) {
        stored.admission = admissionProtectedByPassword(stored.admission);
      }
    }
  }

  revokeWhere(matches: (holder: TunnelHolder) => boolean): void {
    for (const [ticket, stored] of this.tickets) {
      if (matches({ sessionId: stored.sessionId ?? null, admission: stored.admission ?? null })) {
        this.tickets.delete(ticket);
      }
    }
  }

  clear(): void {
    this.tickets.clear();
  }

  private purgeExpired(now: number): void {
    for (const [ticket, stored] of this.tickets) {
      if (now >= stored.expiresAtMs) {
        this.tickets.delete(ticket);
      }
    }
  }
}
