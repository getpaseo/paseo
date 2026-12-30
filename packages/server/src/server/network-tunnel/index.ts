import type pino from "pino";
import { WS_CLOSE_DAEMON_AUTH_FAILED } from "@getpaseo/protocol/websocket-close-codes";
import type { DaemonPermission } from "../authorization/index.js";
import {
  bindAdmissionToCredential,
  NetworkTunnelTicketStore,
  promoteAdmissionToPassword,
  type IssuedTunnelTicket,
  type NetworkTunnelTicketStoreOptions,
  type TunnelAdmission,
  type TunnelAdmissionTransition,
  type TunnelHolder,
  type TunnelTicketIdentity,
} from "./internal/ticket-store.js";
import type { HostResolver } from "./internal/destination-policy.js";
import { TunnelSession, type TunnelSocketLike } from "./internal/tunnel-session.js";

export type { IssuedTunnelTicket, TunnelAdmission, TunnelSocketLike, TunnelTicketIdentity };

export interface NetworkTunnelServiceOptions {
  ticketStore?: NetworkTunnelTicketStoreOptions;
  maxConcurrentStreams?: number;
  maxFramePayloadBytes?: number;
  initialStreamWindowBytes?: number;
  initialConnectionWindowBytes?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  resolveHost?: HostResolver;
}

export class NetworkTunnelService {
  private readonly tickets: NetworkTunnelTicketStore;
  private readonly activeSessions = new Set<TunnelSession>();
  private readonly options: NetworkTunnelServiceOptions;

  constructor(options: NetworkTunnelServiceOptions = {}) {
    this.options = options;
    this.tickets = new NetworkTunnelTicketStore(options.ticketStore);
  }

  get activeSessionCount(): number {
    return this.activeSessions.size;
  }

  createTicket(identity: {
    principalId: string;
    permissions: readonly DaemonPermission[];
    sessionId?: string;
    admission?: TunnelAdmission;
  }): IssuedTunnelTicket {
    return this.tickets.issue(identity);
  }

  redeemTicket(ticket: string): TunnelTicketIdentity | null {
    return this.tickets.redeem(ticket);
  }

  attachTunnelSocket(
    ws: TunnelSocketLike,
    params: {
      principalId: string;
      sessionId?: string;
      admission?: TunnelAdmission;
      logger: pino.Logger;
    },
  ): TunnelSession {
    const session = new TunnelSession({
      ws,
      principalId: params.principalId,
      sessionId: params.sessionId,
      admission: params.admission,
      logger: params.logger,
      maxConcurrentStreams: this.options.maxConcurrentStreams,
      maxFramePayloadBytes: this.options.maxFramePayloadBytes,
      initialStreamWindowBytes: this.options.initialStreamWindowBytes,
      initialConnectionWindowBytes: this.options.initialConnectionWindowBytes,
      connectTimeoutMs: this.options.connectTimeoutMs,
      idleTimeoutMs: this.options.idleTimeoutMs,
      idleCheckIntervalMs: this.options.idleCheckIntervalMs,
      resolveHost: this.options.resolveHost,
      onClose: () => {
        this.activeSessions.delete(session);
      },
    });
    if (!session.isClosed) {
      this.activeSessions.add(session);
    }
    return session;
  }

  revokePrincipal(principalId: string): void {
    this.tickets.revokePrincipal(principalId);
    for (const session of Array.from(this.activeSessions)) {
      if (session.principalId === principalId) {
        session.close(WS_CLOSE_DAEMON_AUTH_FAILED, "Tunnel permission revoked");
      }
    }
  }

  revokeSession(sessionId: string): void {
    this.tickets.revokeSession(sessionId);
    for (const session of Array.from(this.activeSessions)) {
      if (session.sessionId === sessionId) {
        session.close(WS_CLOSE_DAEMON_AUTH_FAILED, "Tunnel permission revoked");
      }
    }
  }

  /**
   * A session that enrolled its device under an open policy or from password-only standing now
   * holds that credential, so the tickets and tunnels it opened before are revoked with it.
   */
  bindSessionToCredential(sessionId: string, credentialId: string): void {
    this.updateSessionAdmission(sessionId, (admission) =>
      bindAdmissionToCredential(admission, credentialId),
    );
  }

  /**
   * A session that set the first host password under an open policy now stands on that password,
   * so policy changes that revoke unprotected tunnels leave its tickets and tunnels alone while
   * later password changes still revoke them.
   */
  markSessionProtectedByPassword(sessionId: string): void {
    this.updateSessionAdmission(sessionId, promoteAdmissionToPassword);
  }

  /** Revokes the tickets and tunnels admitted with this device credential, whatever became of the issuing session. */
  revokeCredential(credentialId: string): void {
    this.revokeWhere(
      (holder) =>
        holder.admission?.standing === "protected" &&
        holder.admission.credentialId === credentialId,
    );
  }

  /**
   * Revokes the tickets and tunnels admitted without a credential under an open policy, for a
   * policy that no longer admits them. `relayOnly` limits it to those that came through the relay.
   */
  revokeUnprotected(options: { relayOnly: boolean; exceptSessionId?: string }): void {
    this.revokeWhere(
      (holder) =>
        holder.admission?.standing === "unprotected" &&
        (!options.relayOnly || holder.admission.viaRelay) &&
        (options.exceptSessionId === undefined || holder.sessionId !== options.exceptSessionId),
    );
  }

  /** Revokes the tickets and tunnels that came through the relay, for a relay the daemon leaves. */
  revokeRelay(): void {
    this.revokeWhere((holder) => holder.admission?.viaRelay === true);
  }

  /**
   * Revokes tickets and tunnels that rested on an open policy or on the host password alone,
   * including ones whose issuing control session has since expired.
   */
  revokePasswordAndUnprotected(options: { exceptSessionId?: string } = {}): void {
    this.revokeWhere(
      (holder) =>
        (holder.admission?.standing === "unprotected" ||
          holder.admission?.standing === "password") &&
        (options.exceptSessionId === undefined || holder.sessionId !== options.exceptSessionId),
    );
  }

  private updateSessionAdmission(sessionId: string, transition: TunnelAdmissionTransition): void {
    this.tickets.updateSessionAdmission(sessionId, transition);
    for (const session of this.activeSessions) {
      if (session.sessionId === sessionId) {
        session.updateAdmission(transition);
      }
    }
  }

  private revokeWhere(matches: (holder: TunnelHolder) => boolean): void {
    this.tickets.revokeWhere(matches);
    for (const session of Array.from(this.activeSessions)) {
      if (matches({ sessionId: session.sessionId, admission: session.admission })) {
        session.close(WS_CLOSE_DAEMON_AUTH_FAILED, "Tunnel permission revoked");
      }
    }
  }

  close(): void {
    this.tickets.clear();
    for (const session of Array.from(this.activeSessions)) {
      session.close(1001, "Server shutting down");
    }
    this.activeSessions.clear();
  }
}
