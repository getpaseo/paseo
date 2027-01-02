import { ed25519 } from "@noble/curves/ed25519.js";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { buildHostAuthTranscript } from "@getpaseo/protocol/device-auth-transcript";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient, getDaemonHelloRejection, type DaemonTransport } from "./daemon-client.js";
import { generateDeviceKeypair, type DeviceKeypair } from "./device-auth.js";

interface Challenge {
  nonce: string;
  daemonPublicKeyB64: string;
  serverId?: string;
  hostAuth?: { alg: "ed25519"; publicKeyB64: string; signatureB64: string };
}

type Frame = Record<string, unknown>;

const SERVER_ID = "srv_listener";
const LISTENER_NONCE = "bGlzdGVuZXItbm9uY2U=";

function randomKeyB64(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

function dialerNonce(hello: Record<string, unknown> | undefined): string {
  return (hello as { hostAuth: { nonce: string } }).hostAuth.nonce;
}

/** A daemon that answers host links. Each option changes one thing an honest listener does. */
function createListener(
  options: {
    /** Read on every connection, so a test can change who answers the next one. */
    signingKey?: DeviceKeypair;
    /** What a man in the middle does to the honest challenge. */
    tamper?: (challenge: Challenge) => Challenge;
    /** Skips the challenge and answers the hello itself, as an older daemon may. */
    answerHello?: "admit" | { rejected: string } | { close: string };
    rejectProof?: string;
    /** The key the encrypted channel was opened against. */
    channelKeyB64?: string;
    /** Leaves the account out of `server_info`, which then confirms no sign-in. */
    namesNoAccount?: boolean;
  } = {},
) {
  let signingKey = options.signingKey ?? generateDeviceKeypair();
  let drop = () => {};
  const x25519KeyB64 = randomKeyB64();
  const dials: { headers?: Record<string, string>; protocols?: string[] }[] = [];
  const sent: Frame[] = [];
  const sentTexts: string[] = [];

  const serverInfo = {
    type: "session",
    message: {
      type: "status",
      payload: {
        status: "server_info",
        serverId: SERVER_ID,
        hostname: "listener",
        version: "0.24.0",
        ...(options.namesNoAccount
          ? {}
          : { currentAccount: { id: "acc_dialer", label: "Dialer", avatarRevision: null } }),
      },
    },
  };

  const honestChallenge = (hello: Frame): Challenge => {
    const { publicKeyB64 } = hello.device as { publicKeyB64: string };
    const { nonce } = hello.hostAuth as { nonce: string };
    const transcript = buildHostAuthTranscript({
      role: "listener",
      serverId: SERVER_ID,
      listenerX25519KeyB64: x25519KeyB64,
      listenerSigningKeyB64: signingKey.publicKeyB64,
      dialerSigningKeyB64: publicKeyB64,
      dialerNonce: nonce,
      listenerNonce: LISTENER_NONCE,
    });
    return {
      nonce: LISTENER_NONCE,
      daemonPublicKeyB64: x25519KeyB64,
      serverId: SERVER_ID,
      hostAuth: {
        alg: "ed25519",
        publicKeyB64: signingKey.publicKeyB64,
        signatureB64: Buffer.from(ed25519.sign(transcript, signingKey.privateKeyBytes)).toString(
          "base64",
        ),
      },
    };
  };

  const transportFactory = (dial: {
    headers?: Record<string, string>;
    protocols?: string[];
  }): DaemonTransport => {
    dials.push({ headers: dial.headers, protocols: dial.protocols });
    const messages = new Set<(data: unknown, isBinary: boolean) => void>();
    const closes = new Set<(event?: unknown) => void>();
    let closed = false;
    const close = (code = 1000, reason = "") => {
      if (closed) return;
      closed = true;
      for (const handler of closes) handler({ code, reason });
    };
    drop = () => close(1006, "network drop");
    const emit = (frame: unknown) =>
      queueMicrotask(() => {
        if (closed) return;
        for (const handler of messages) handler(JSON.stringify(frame), false);
      });
    const reject = (reason: string) => {
      emit({ type: "hello.rejected", reason });
      queueMicrotask(() => close(4401, reason));
    };
    return {
      peerPublicKeyB64: options.channelKeyB64 === "own" ? x25519KeyB64 : options.channelKeyB64,
      onOpen(handler) {
        queueMicrotask(handler);
        return () => {};
      },
      onClose(handler) {
        closes.add(handler);
        return () => closes.delete(handler);
      },
      onError: () => () => {},
      onMessage(handler) {
        messages.add(handler);
        return () => messages.delete(handler);
      },
      close,
      send(data) {
        sentTexts.push(String(data));
        const frame = JSON.parse(String(data)) as Frame;
        sent.push(frame);
        if (frame.type === "hello.proof") {
          if (options.rejectProof) reject(options.rejectProof);
          else emit(serverInfo);
          return;
        }
        if (frame.type !== "hello") return;
        const answer = options.answerHello;
        if (answer === "admit") emit(serverInfo);
        else if (answer && "rejected" in answer) reject(answer.rejected);
        else if (answer) queueMicrotask(() => close(4401, answer.close));
        else {
          const challenge = honestChallenge(frame);
          emit({ type: "hello.challenge", ...(options.tamper?.(challenge) ?? challenge) });
        }
      },
    };
  };

  return {
    signingKey,
    x25519KeyB64,
    /** Cuts the open connection, as a network drop does. */
    drop: () => drop(),
    replaceSigningKey: () => {
      signingKey = generateDeviceKeypair();
    },
    transportFactory,
    dials,
    /** Every frame as it went over the wire. */
    sentTexts,
    hellos: () => sent.filter((frame) => frame.type === "hello"),
    proofs: () => sent.filter((frame) => frame.type === "hello.proof"),
  };
}

describe("host link sign-in", () => {
  const clients: DaemonClient[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  function dial(
    listener: ReturnType<typeof createListener>,
    config: Partial<ConstructorParameters<typeof DaemonClient>[0]> = {},
  ) {
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_dialer",
      transportFactory: listener.transportFactory,
      reconnect: { enabled: true, baseDelayMs: 60_000, maxDelayMs: 60_000 },
      hostAuth: {
        signingKey: generateDeviceKeypair(),
        knownSigningKeysB64: () => [listener.signingKey.publicKeyB64],
      },
      ...config,
    });
    clients.push(client);
    // Settles on the first disconnect, whether or not the client will retry.
    const disconnected = new Promise<{ failureCode?: string; nextRetryAt?: string }>((resolve) => {
      client.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected") resolve(state);
      });
    });
    const connected = client.connect();
    connected.catch(() => {});
    return { client, connected, disconnected };
  }

  it("signs the exact paseo-host-auth/1 dialer bytes once the listener has proved its key", async () => {
    const listener = createListener();
    const signingKey = generateDeviceKeypair();
    const { connected } = dial(listener, {
      hostAuth: {
        signingKey,
        knownSigningKeysB64: () => [listener.signingKey.publicKeyB64],
        pairing: { token: "paseo_pair_secret", serverId: "srv_dialer", label: "Laptop" },
      },
    });
    await connected;

    const [hello] = listener.hellos();
    const [proof] = listener.proofs();
    expect(hello?.device).toMatchObject({ alg: "ed25519", publicKeyB64: signingKey.publicKeyB64 });
    expect(listener.sentTexts[0]).not.toContain("paseo_pair_secret");
    expect(proof?.hostPairing).toEqual({
      token: "paseo_pair_secret",
      serverId: "srv_dialer",
      label: "Laptop",
    });
    const transcript = buildHostAuthTranscript({
      role: "dialer",
      serverId: SERVER_ID,
      listenerX25519KeyB64: listener.x25519KeyB64,
      listenerSigningKeyB64: listener.signingKey.publicKeyB64,
      dialerSigningKeyB64: signingKey.publicKeyB64,
      dialerNonce: dialerNonce(hello),
      listenerNonce: LISTENER_NONCE,
    });
    expect(
      ed25519.verify(
        Buffer.from(String(proof?.signatureB64), "base64"),
        transcript,
        Buffer.from(signingKey.publicKeyB64, "base64"),
        { zip215: false },
      ),
    ).toBe(true);
  });

  const reconnect = { enabled: true, baseDelayMs: 1, maxDelayMs: 1 };

  function nextFailureCode(client: DaemonClient) {
    return new Promise<string>((resolve) => {
      client.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected" && state.failureCode) resolve(state.failureCode);
      });
    });
  }

  function pairWithoutPin(listener: ReturnType<typeof createListener>) {
    const paired: { serverId: string; listenerSigningKeyB64: string }[] = [];
    const dialed = dial(listener, {
      reconnect,
      hostAuth: {
        signingKey: generateDeviceKeypair(),
        pairing: { token: "paseo_pair_secret", serverId: "srv_dialer" },
      },
      onHostPaired: (host) => paired.push(host),
    });
    return { ...dialed, paired };
  }

  it("leaves the token that paired it out of the next connection, and says once which key was proved", async () => {
    const listener = createListener();
    const { connected, paired } = pairWithoutPin(listener);
    await connected;
    listener.drop();
    await expect.poll(() => listener.proofs().length).toBe(2);

    const [first, second] = listener.proofs();
    expect(first).toHaveProperty("hostPairing");
    expect(second).not.toHaveProperty("hostPairing");
    expect(paired).toEqual([
      { serverId: SERVER_ID, listenerSigningKeyB64: listener.signingKey.publicKeyB64 },
    ]);
  });

  it("accepts only the key that was proved while pairing once it reconnects, though the link named none", async () => {
    const listener = createListener();
    const { client, connected } = pairWithoutPin(listener);
    await connected;
    const failed = nextFailureCode(client);
    listener.replaceSigningKey();
    listener.drop();

    expect(await failed).toBe("host_key_changed");
    expect(listener.proofs()).toHaveLength(1);
  });

  it("sends the token again on the next connection when the listener never confirmed the sign-in", async () => {
    const listener = createListener({ namesNoAccount: true });
    const { connected, paired } = pairWithoutPin(listener);
    await connected;
    listener.drop();
    await expect.poll(() => listener.proofs().length).toBe(2);

    expect(listener.proofs()[1]).toHaveProperty("hostPairing");
    expect(paired).toEqual([]);
  });

  it("sends the signing key as its only credential", async () => {
    const listener = createListener();
    const { connected } = dial(listener, {
      password: "hunter2",
      authHeader: "Bearer hunter2",
      invite: "inv_human",
      pluginAuth: { pluginId: "sso", payload: { secret: "hunter2" } },
    });
    await connected;

    const [hello] = listener.hellos();
    expect(hello).not.toHaveProperty("auth");
    expect(hello).not.toHaveProperty("invite");
    expect(hello?.capabilities).toMatchObject({ [CLIENT_CAPS.deviceAuth]: true });
    expect(listener.dials).toEqual([{ headers: {}, protocols: undefined }]);
  });

  it("uses a new nonce for every connection", async () => {
    const first = createListener();
    const second = createListener();
    await Promise.all([dial(first).connected, dial(second).connected]);
    const nonces = [first, second].map((listener) => dialerNonce(listener.hellos()[0]));
    expect(nonces[0]).not.toBe(nonces[1]);
    expect(Buffer.from(nonces[0], "base64")).toHaveLength(32);
  });

  it("stops for an impostor that proves a key of its own", async () => {
    const listener = createListener();
    const { disconnected } = dial(listener, {
      hostAuth: {
        signingKey: generateDeviceKeypair(),
        knownSigningKeysB64: () => [generateDeviceKeypair().publicKeyB64],
      },
    });
    const state = await disconnected;
    expect(state.failureCode).toBe("host_key_changed");
    expect(state.nextRetryAt).toBeUndefined();
    expect(listener.proofs()).toEqual([]);
  });

  it("stops when the encrypted channel ends at another key than the one the listener signed", async () => {
    const listener = createListener({ channelKeyB64: randomKeyB64() });
    const { disconnected } = dial(listener);
    const state = await disconnected;
    expect(state.failureCode).toBe("host_key_changed");
    expect(state.nextRetryAt).toBeUndefined();
    expect(listener.proofs()).toEqual([]);
  });

  it("signs in through an encrypted channel that ends at the signed key", async () => {
    const listener = createListener({ channelKeyB64: "own" });
    await dial(listener).connected;
    expect(listener.proofs()).toHaveLength(1);
  });

  it("stops when the listener names another encryption key than the link does", async () => {
    const listener = createListener();
    const { disconnected } = dial(listener, { pinnedDaemonPublicKeyB64: randomKeyB64() });
    expect((await disconnected).failureCode).toBe("host_key_changed");
    expect(listener.proofs()).toEqual([]);
  });

  it("stops when another daemon than the expected one answers", async () => {
    const listener = createListener();
    const { disconnected } = dial(listener, { serverId: "srv_expected" });
    const state = await disconnected;
    expect(state.failureCode).toBe("DAEMON_IDENTITY_MISMATCH");
    expect(listener.proofs()).toEqual([]);
  });

  it.each<[string, (challenge: Challenge) => Challenge]>([
    ["a stripped proof", ({ hostAuth: _hostAuth, ...challenge }) => challenge],
    ["a stripped serverId", ({ serverId: _serverId, ...challenge }) => challenge],
    ["a swapped encryption key", (c) => ({ ...c, daemonPublicKeyB64: randomKeyB64() })],
    ["a swapped nonce", (c) => ({ ...c, nonce: randomKeyB64() })],
    ["a swapped serverId", (c) => ({ ...c, serverId: "srv_other" })],
    [
      "a signature that is not base64",
      (c) => ({ ...c, hostAuth: { ...c.hostAuth!, signatureB64: "***" } }),
    ],
  ])("signs nothing for %s, and retries", async (_name, tamper) => {
    const listener = createListener({ tamper });
    const { disconnected } = dial(listener);
    const state = await disconnected;
    expect(state.failureCode).toBe("host_auth_unsupported");
    expect(state.nextRetryAt).toEqual(expect.any(String));
    expect(listener.proofs()).toEqual([]);
  });

  it.each<[string, NonNullable<Parameters<typeof createListener>[0]>["answerHello"]]>([
    ["admits without a challenge", "admit"],
    ["asks for a password", { rejected: "password_required" }],
    ["closes the way an older daemon does", { close: "Password required" }],
  ])("does not trust a daemon that %s, and retries", async (_name, answerHello) => {
    const listener = createListener({ answerHello });
    const { client, disconnected } = dial(listener);
    const state = await disconnected;
    expect(state.failureCode).toBe("host_auth_unsupported");
    expect(state.nextRetryAt).toEqual(expect.any(String));
    expect(client.getLastServerInfoMessage()).toBeNull();
  });

  it("stops when a listener that proved its key refuses this host", async () => {
    const listener = createListener({ rejectProof: "credential_revoked" });
    const { connected, disconnected } = dial(listener);
    const error = await connected.catch((reason: unknown) => reason);
    expect(getDaemonHelloRejection(error)?.reason).toBe("credential_revoked");
    expect((await disconnected).nextRetryAt).toBeUndefined();
  });

  it("refuses to send a pairing token through a Relay without encryption", async () => {
    const listener = createListener();
    const { connected } = dial(listener, {
      url: "wss://relay.paseo.sh/ws?role=client&serverId=srv_listener&v=2",
    });
    await expect(connected).rejects.toThrow("Relay credentials require E2EE");
    expect(listener.dials).toEqual([]);
  });
});
