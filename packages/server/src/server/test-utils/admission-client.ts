import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { buildHostAuthTranscript } from "@getpaseo/protocol/device-auth-transcript";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { openClientSecureChannel, type Transport } from "@getpaseo/relay/e2ee";
import { WebSocket } from "ws";
import { buildDeviceAuthTranscript } from "../access/index.js";

/**
 * A client that puts each app generation's admission frames on the wire itself, so it keeps behaving
 * like that generation after the SDK changes. The frames were checked against the client code at
 * v0.22.4 (Stable), e81d0ce04c^ and e81d0ce04c (Nightly before and since #14501):
 *
 * - a password goes in `hello.auth`, and off the relay also in the upgrade's Authorization header
 *   and `paseo.bearer.*` subprotocol;
 * - a device key goes in `hello.device` and signs the daemon's `hello.challenge`;
 * - an invitation token goes in `hello.invite`, alongside the new device key.
 *
 * Only the capabilities that admission reads are declared.
 */

export type Route = "socket" | "direct" | "relay";

export const ROUTES: readonly Route[] = ["socket", "direct", "relay"];

export interface DeviceKey {
  secretKey: Uint8Array;
  publicKeyB64: string;
}

export interface Credentials {
  password?: string;
  /**
   * The password sent as the socket opens, when it differs from the one in `hello`, as from a proxy
   * that adds the header, or `null` to send none there. The relay has no such place.
   */
  upgradePassword?: string | null;
  /** A sign-in plugin's own credential, in place of a password. */
  pluginAuth?: Record<string, unknown>;
  key?: DeviceKey;
  /** Declares `keeps_host_password`, as apps and the SDK do from #14807 on. */
  keepsHostPassword?: boolean;
  invite?: string;
  /** Signs in as a host with `key`, as connected hosts do from v0.24.0 on. */
  hostAuth?: { serverId: string; token?: string };
  /** Sends this proof in place of a signed one, as a replay would. */
  recordedProof?: Record<string, unknown>;
  /** Hears each proof just before it is sent. */
  onProof?: (proof: Record<string, unknown>) => void;
  /** Where a test holds the signed challenge, to change the host while the device is signing in. */
  beforeProof?: () => Promise<void>;
}

export interface DaemonAddress {
  serverId: string;
  port: number;
  socketPath: string;
  relay: { port: number; daemonPublicKeyB64: string };
}

export interface Connection {
  /**
   * The role the permissions amount to, after the account label when it is not the Owner's, with
   * `+ device credential` when the daemon signed the session in as a stored device. A refusal reads `refused <reason> [<accepted methods>], closed <code> <reason>`,
   * or only `closed ...` when the daemon closed without answering the hello.
   */
  outcome: string;
  accountId: string | null;
  credentialId: string | null;
  /** Sends a session RPC and returns the response. Rejects if the daemon disconnects first. */
  request(message: Record<string, unknown>): Promise<SessionMessage>;
  /** `open` while the daemon still serves this session, otherwise how it was closed. */
  status(): Promise<string>;
  close(): void;
}

export interface SessionMessage {
  type: string;
  payload?: Record<string, unknown>;
}

interface PendingRequest {
  resolve(message: SessionMessage): void;
  reject(error: Error): void;
}

interface Wire {
  send(frame: unknown): void;
  close(): void;
}

interface WireListener {
  frame(frame: Record<string, unknown>): void;
  closed(description: string): void;
}

export function createDeviceKey(): DeviceKey {
  const { secretKey, publicKey } = ed25519.keygen();
  return { secretKey, publicKeyB64: Buffer.from(publicKey).toString("base64") };
}

let connectionCounter = 0;

export async function connectClient(
  daemon: DaemonAddress,
  route: Route,
  credentials: Credentials,
): Promise<Connection> {
  connectionCounter += 1;
  const { password, upgradePassword = password, pluginAuth, key, invite } = credentials;
  const { keepsHostPassword, beforeProof = async () => {} } = credentials;
  const { hostAuth, recordedProof, onProof } = credentials;
  const hostNonce = Buffer.from(randomBytes(32)).toString("base64");
  let rejection: string | null = null;
  let closedAs: string | null = null;
  let serverInfo: Record<string, unknown> | null = null;
  let onPong: (() => void) | null = null;
  let settle: (() => void) | null = null;
  let wire: Wire;
  const pending = new Map<string, PendingRequest>();
  let requestCounter = 0;

  const listener: WireListener = {
    frame(frame) {
      if (frame.type === "pong") {
        onPong?.();
      } else if (frame.type === "hello.rejected") {
        rejection = `refused ${frame.reason} [${(frame.accepts as string[]).join(", ")}]`;
      } else if (frame.type === "hello.challenge" && key) {
        const transcript = hostAuth
          ? buildHostAuthTranscript({
              role: "dialer",
              serverId: daemon.serverId,
              listenerX25519KeyB64: String(frame.daemonPublicKeyB64),
              listenerSigningKeyB64: (frame.hostAuth as { publicKeyB64: string }).publicKeyB64,
              dialerSigningKeyB64: key.publicKeyB64,
              dialerNonce: hostNonce,
              listenerNonce: String(frame.nonce),
            })
          : buildDeviceAuthTranscript({
              serverId: daemon.serverId,
              daemonPublicKeyB64: String(frame.daemonPublicKeyB64),
              nonce: String(frame.nonce),
            });
        const proof = recordedProof ?? {
          type: "hello.proof",
          alg: "ed25519",
          signatureB64: Buffer.from(ed25519.sign(transcript, key.secretKey)).toString("base64"),
          ...(hostAuth?.token
            ? { hostPairing: { token: hostAuth.token, serverId: hostAuth.serverId } }
            : {}),
        };
        onProof?.(proof);
        void beforeProof().then(() => wire.send(proof));
      } else if (frame.type === "session") {
        const message = frame.message as SessionMessage;
        const requestId = String(message.payload?.requestId);
        pending.get(requestId)?.resolve(message);
        pending.delete(requestId);
        if (message.type === "status" && message.payload?.status === "server_info") {
          serverInfo = message.payload;
          settle?.();
        }
      }
    },
    closed(description) {
      closedAs ??= `closed ${description}`;
      for (const request of pending.values()) {
        request.reject(new Error(`The daemon disconnected before answering: ${closedAs}`));
      }
      pending.clear();
      onPong?.();
      settle?.();
    },
  };

  const answered = new Promise<void>((resolve) => {
    settle = resolve;
  });
  wire =
    route === "relay"
      ? await openRelayWire(daemon, listener)
      : await openSocketWire(daemon, route, upgradePassword ?? undefined, listener);
  wire.send({
    type: "hello",
    clientId: `cid_admission_${connectionCounter}`,
    clientType: "mobile",
    protocolVersion: 1,
    appVersion: "0.22.4",
    ...(password ? { auth: { kind: "password", password } } : {}),
    ...(pluginAuth ? { auth: { kind: "plugin", payload: pluginAuth } } : {}),
    ...(key ? { device: { alg: "ed25519", publicKeyB64: key.publicKeyB64 } } : {}),
    ...(invite ? { invite } : {}),
    ...(hostAuth ? { hostAuth: { nonce: hostNonce } } : {}),
    capabilities: {
      [CLIENT_CAPS.helloRejection]: true,
      [CLIENT_CAPS.evolvableHelloRejection]: true,
      ...(key ? { [CLIENT_CAPS.deviceAuth]: true } : {}),
      ...(keepsHostPassword ? { [CLIENT_CAPS.keepsHostPassword]: true } : {}),
    },
  });
  await answered;

  // Assigned from the listener, which narrowing cannot see.
  const info = serverInfo as Record<string, unknown> | null;
  const accountId = info ? ((info.currentAccount as { id: string } | undefined)?.id ?? null) : null;
  const credentialId = info ? ((info.currentCredentialId as string | null) ?? null) : null;

  return {
    outcome: info
      ? describeAdmission(info, credentialId)
      : [rejection, closedAs].filter(Boolean).join(", "),
    accountId,
    credentialId,
    request(message) {
      if (closedAs) return Promise.reject(new Error(`Already ${closedAs}`));
      requestCounter += 1;
      const requestId = `admission_${requestCounter}`;
      const response = new Promise<SessionMessage>((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
      });
      wire.send({ type: "session", message: { ...message, requestId } });
      return response;
    },
    async status() {
      if (closedAs) return closedAs;
      // Frames arrive in order, so a close the daemon already sent is seen before this pong.
      const ponged = new Promise<void>((resolve) => {
        onPong = resolve;
      });
      wire.send({ type: "ping" });
      await ponged;
      return closedAs ?? "open";
    },
    close: () => wire.close(),
  };
}

function describeAdmission(info: Record<string, unknown>, credentialId: string | null): string {
  const account = info.currentAccount as { id: string; label: string } | undefined;
  const role = describeRole(info.permissions as string[]);
  const name = account?.id === "owner" ? role : `${account?.label ?? "no account"} ${role}`;
  return credentialId ? `${name} + device credential` : name;
}

function describeRole(permissions: string[]): string {
  const held = [...permissions].sort().join(" ");
  for (const [role, preset] of Object.entries(ACCESS_PERMISSION_PRESETS)) {
    if ([...preset].sort().join(" ") === held) return role;
  }
  return `permissions(${held})`;
}

async function openSocketWire(
  daemon: DaemonAddress,
  route: "socket" | "direct",
  password: string | undefined,
  listener: WireListener,
): Promise<Wire> {
  const ws = new WebSocket(
    `ws://127.0.0.1:${daemon.port}/ws`,
    password ? [`paseo.bearer.${password}`] : undefined,
    {
      ...(password ? { headers: { Authorization: `Bearer ${password}` } } : {}),
      ...(route === "socket" ? { createConnection: () => connect(daemon.socketPath) } : {}),
    },
  );
  ws.on("message", (data) => listener.frame(JSON.parse(data.toString())));
  ws.on("close", (code, reason) => listener.closed(`${code} ${reason.toString()}`));
  await opened(ws);
  return {
    send: (frame) => ws.send(JSON.stringify(frame)),
    close: () => ws.close(),
  };
}

async function openRelayWire(daemon: DaemonAddress, listener: WireListener): Promise<Wire> {
  const ws = new WebSocket(
    buildRelayWebSocketUrl({
      endpoint: `127.0.0.1:${daemon.relay.port}`,
      useTls: false,
      serverId: daemon.serverId,
      role: "client",
    }),
  );
  await opened(ws);
  const transport: Transport = {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data: Buffer, isBinary) => {
    transport.onmessage?.({
      data: isBinary ? new Uint8Array(data).slice().buffer : data.toString(),
      isBinary,
    });
  });
  ws.on("close", (code, reason) => transport.onclose?.(code, reason.toString()));
  ws.on("error", (error) => transport.onerror?.(error));
  const channel = await openClientSecureChannel(transport, {
    daemonPublicKeyB64: daemon.relay.daemonPublicKeyB64,
    events: {
      onmessage: (data) => listener.frame(JSON.parse(data as string)),
      onclose: (code, reason) => listener.closed(`${code} ${reason}`),
    },
  });
  return {
    send: (frame) =>
      void channel
        .send(JSON.stringify(frame))
        .catch((error: Error) => listener.closed(`before a send: ${error.message}`)),
    close: () => ws.close(),
  };
}

/** Resolves once open. The listener stays, so a later socket error surfaces as its close. */
function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.on("error", reject);
  });
}
