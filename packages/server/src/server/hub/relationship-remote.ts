import { WebSocket } from "ws";
import { z } from "zod";
import { webSocketProxyAgent } from "../network/index.js";
import type { WebSocketLike } from "../websocket-server.js";

const SOCKET_PING_INTERVAL_MS = 10_000;
const SOCKET_PONG_TIMEOUT_MS = 45_000;

export interface HubEnrollment {
  daemonId: string;
  idempotencyKey: string;
  hubOrigin: string;
  token: string;
  hostname: string;
  serverId: string;
  /**
   * SHA-256 fingerprint of the daemon's pairing public key.
   * Sent under the `daemonPublicKey` field for Hub schema compatibility (older Hub rows hold a raw key).
   */
  daemonPublicKey: string;
  credentialVerifier: string;
  permissions: string[];
}

export interface HubEnrollmentResult {
  daemonId: string;
  permissions: string[];
  webSocketUrl: string;
}

export interface HubPermissionUpdate {
  daemonId: string;
  hubOrigin: string;
  credential: string;
  permissions: string[];
}

export interface HubRevocation {
  daemonId: string;
  hubOrigin: string;
  credential: string;
}

export interface HubSocketCredentials {
  daemonId: string;
  webSocketUrl: string;
  credential: string;
}

export interface HubSocketEvents {
  connected(socket: WebSocketLike, sessionProtocol: "legacy" | "session-v1"): void;
  rejected(statusCode: 401 | 403): void;
  closed(code: number, reason?: string): void;
  failed(error: Error): void;
}

export interface HubSocketConnection {
  close(): void;
}

export interface HubRelationshipRemote {
  enroll(input: HubEnrollment): Promise<HubEnrollmentResult>;
  updatePermissions(input: HubPermissionUpdate): Promise<{ permissions: string[] }>;
  revoke(input: HubRevocation): Promise<void>;
  openSocket(input: HubSocketCredentials, events: HubSocketEvents): HubSocketConnection;
}

export class HubEnrollmentRejectedError extends Error {
  constructor(readonly statusCode: number) {
    super(`Hub enrollment failed (${statusCode})`);
    this.name = "HubEnrollmentRejectedError";
  }
}

const EnrollmentResultSchema = z.object({
  daemonId: z.string(),
  permissions: z.array(z.string()),
  webSocketUrl: z
    .string()
    .url()
    .refine((value) => ["ws:", "wss:"].includes(new URL(value).protocol), {
      message: "Hub WebSocket URL must use ws or wss",
    })
    .refine((value) => new URL(value).hash === "", {
      message: "Hub WebSocket URL cannot include a fragment",
    }),
});

function ensureWebSocketMatchesHubOrigin(hubOrigin: string, webSocketUrl: string): void {
  const hub = new URL(hubOrigin);
  const socket = new URL(webSocketUrl);
  const expectedProtocol = hub.protocol === "https:" ? "wss:" : "ws:";
  if (socket.protocol !== expectedProtocol || socket.host !== hub.host) {
    throw new Error("Hub WebSocket URL must match the Hub origin");
  }
}

export class DirectHubRelationshipRemote implements HubRelationshipRemote {
  private readonly requestTimeoutMs: number;

  constructor(options: { requestTimeoutMs?: number } = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  async enroll(input: HubEnrollment): Promise<HubEnrollmentResult> {
    return this.withRequestTimeout(async (signal) => {
      const response = await fetch(`${input.hubOrigin}/api/daemons/enroll`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${input.token}`,
        },
        body: JSON.stringify({
          daemonId: input.daemonId,
          idempotencyKey: input.idempotencyKey,
          hostname: input.hostname,
          serverId: input.serverId,
          daemonPublicKey: input.daemonPublicKey,
          credentialVerifier: input.credentialVerifier,
          permissions: input.permissions,
        }),
        signal,
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new HubEnrollmentRejectedError(response.status);
        }
        throw new Error(`Hub enrollment failed (${response.status})`);
      }
      const enrollment = EnrollmentResultSchema.parse(await response.json());
      ensureWebSocketMatchesHubOrigin(input.hubOrigin, enrollment.webSocketUrl);
      return enrollment;
    });
  }

  async updatePermissions(input: HubPermissionUpdate): Promise<{ permissions: string[] }> {
    return this.withRequestTimeout(async (signal) => {
      const response = await fetch(
        `${input.hubOrigin}/api/daemons/${encodeURIComponent(input.daemonId)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${input.credential}`,
          },
          body: JSON.stringify({ permissions: input.permissions }),
          signal,
        },
      );
      if (!response.ok) throw new Error(`Hub permission update failed (${response.status})`);
      return z.object({ permissions: z.array(z.string()) }).parse(await response.json());
    });
  }

  async revoke(input: HubRevocation): Promise<void> {
    await this.withRequestTimeout(async (signal) => {
      const response = await fetch(
        `${input.hubOrigin}/api/daemons/${encodeURIComponent(input.daemonId)}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${input.credential}` },
          signal,
        },
      );
      if (!response.ok && ![401, 403, 404].includes(response.status)) {
        throw new Error(`Hub revocation failed (${response.status})`);
      }
    });
  }

  openSocket(input: HubSocketCredentials, events: HubSocketEvents): HubSocketConnection {
    let sessionProtocol: "legacy" | "session-v1" = "legacy";
    const socket = new WebSocket(input.webSocketUrl, {
      agent: webSocketProxyAgent(input.webSocketUrl),
      handshakeTimeout: this.requestTimeoutMs,
      headers: {
        authorization: `Bearer ${input.credential}`,
        "x-paseo-daemon-id": input.daemonId,
        "x-paseo-session-protocol": "1",
      },
    });
    let settled = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const stopHeartbeat = () => {
      clearInterval(heartbeat);
      heartbeat = undefined;
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      stopHeartbeat();
      socket.terminate();
      events.failed(error);
    };
    let lastPongAt = 0;
    socket.on("pong", () => {
      lastPongAt = Date.now();
    });
    socket.once("upgrade", (response) => {
      if (response.headers["x-paseo-session-protocol"] === "1") {
        sessionProtocol = "session-v1";
      }
    });
    socket.once("open", () => {
      if (settled) return;
      lastPongAt = Date.now();
      heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastPongAt >= SOCKET_PONG_TIMEOUT_MS) {
          fail(new Error("Hub WebSocket heartbeat timed out"));
          return;
        }
        socket.ping(undefined, undefined, (error) => {
          if (error) fail(error);
        });
      }, SOCKET_PING_INTERVAL_MS);
      heartbeat.unref?.();
      events.connected(socket as WebSocketLike, sessionProtocol);
    });
    socket.once("unexpected-response", (_request, response) => {
      if (settled) {
        response.destroy();
        return;
      }
      settled = true;
      response.destroy();
      socket.terminate();
      if (response.statusCode === 401 || response.statusCode === 403) {
        events.rejected(response.statusCode);
        return;
      }
      events.closed(1006);
    });
    socket.once("close", (code, reason) => {
      stopHeartbeat();
      if (settled) return;
      settled = true;
      events.closed(code, reason.toString());
    });
    socket.once("error", fail);
    return socket;
  }

  private async withRequestTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timeout.unref?.();
    try {
      return await operation(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Hub request timed out", { cause: error });
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}
