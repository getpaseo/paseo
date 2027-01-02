import { ed25519 } from "@noble/curves/ed25519.js";
import { buildHostAuthTranscript } from "@getpaseo/protocol/device-auth-transcript";
import type { WSHelloChallengeMessage, WSHelloProofMessage } from "@getpaseo/protocol/messages";
import { DaemonConnectionError } from "./daemon-connection-error.js";
import {
  decodeBase64ToExactBytes,
  encodeBytesToBase64,
  type DeviceKeypair,
} from "./device-auth.js";

/** Signs in as a paired host. It replaces every other credential the client is configured with. */
export interface HostAuth {
  /** This daemon's own signing key. */
  signingKey: DeviceKeypair;
  /**
   * Every signing key known for the listener, asked once it has said who it is. It must match them
   * all, so none can hold two that differ. Without one, any listener that proves a key passes.
   */
  knownSigningKeysB64?: (listenerServerId: string) => readonly string[];
  /** Pairs with the listener. Sent only after the listener has proved its key. */
  pairing?: { token: string; serverId: string; label?: string };
}

/** What a client signs in with from the moment the listener has admitted it. */
export function afterAdmission(hostAuth: HostAuth, listener: ProvedListener): HostAuth {
  return {
    signingKey: hostAuth.signingKey,
    knownSigningKeysB64: () => [listener.signingKeyB64],
  };
}

/** What the dialer already knows about the listener, and holds its challenge against. */
export interface ExpectedListener {
  serverId: string | null;
  signingKeysB64: (serverId: string) => readonly string[];
  /** Every X25519 key known for the listener: the one in the link, and the encrypted channel's. */
  x25519KeysB64: readonly (string | null | undefined)[];
}

/** A listener that holds its signing key, and the values both sides sign. */
export interface ProvedListener {
  serverId: string;
  x25519KeyB64: string;
  signingKeyB64: string;
  dialerNonce: string;
  listenerNonce: string;
}

const NONCE_BYTES = 32;
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

export function createHostAuthNonce(): string {
  return encodeBytesToBase64(globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

/** A listener that gave no usable proof. An older daemon does this too, so the caller may retry. */
export function hostAuthUnsupported(detail?: string): DaemonConnectionError {
  return new DaemonConnectionError(
    `The host did not prove its identity${detail ? ` (${detail})` : ""}. It may need an update.`,
    "host_auth_unsupported",
  );
}

/** Throws a `DaemonConnectionError` unless the listener is the expected one and holds its key. */
export function verifyListener(input: {
  challenge: WSHelloChallengeMessage;
  expected: ExpectedListener;
  dialerNonce: string;
  dialerSigningKeyB64: string;
}): ProvedListener {
  const { challenge, expected } = input;
  const proof = challenge.hostAuth;
  if (!challenge.serverId || !proof) throw hostAuthUnsupported();
  if (expected.serverId && challenge.serverId !== expected.serverId) {
    throw new DaemonConnectionError("Daemon serverId mismatch", "DAEMON_IDENTITY_MISMATCH");
  }
  if (expected.signingKeysB64(challenge.serverId).some((key) => key !== proof.publicKeyB64)) {
    throw hostKeyChanged();
  }
  const listener: ProvedListener = {
    serverId: challenge.serverId,
    x25519KeyB64: challenge.daemonPublicKeyB64,
    signingKeyB64: proof.publicKeyB64,
    dialerNonce: input.dialerNonce,
    listenerNonce: challenge.nonce,
  };
  const { dialerSigningKeyB64 } = input;
  if (!holdsSigningKey({ listener, dialerSigningKeyB64, signatureB64: proof.signatureB64 })) {
    throw hostAuthUnsupported();
  }
  if (expected.x25519KeysB64.some((key) => key && key !== listener.x25519KeyB64)) {
    throw hostKeyChanged();
  }
  return listener;
}

/** The `hello.proof` that signs this daemon in to a listener `verifyListener` accepted. */
export function createHostProof(hostAuth: HostAuth, listener: ProvedListener): WSHelloProofMessage {
  const transcript = transcriptFor({
    role: "dialer",
    listener,
    dialerSigningKeyB64: hostAuth.signingKey.publicKeyB64,
  });
  return {
    type: "hello.proof",
    alg: "ed25519",
    signatureB64: encodeBytesToBase64(
      ed25519.sign(transcript, hostAuth.signingKey.privateKeyBytes),
    ),
    ...(hostAuth.pairing ? { hostPairing: hostAuth.pairing } : {}),
  };
}

function hostKeyChanged(): DaemonConnectionError {
  return new DaemonConnectionError(
    "The host's key is not the one this link was made with.",
    "host_key_changed",
  );
}

function holdsSigningKey(input: {
  listener: ProvedListener;
  dialerSigningKeyB64: string;
  signatureB64: string;
}): boolean {
  const { listener, dialerSigningKeyB64, signatureB64 } = input;
  const publicKey = decodeBase64ToExactBytes(listener.signingKeyB64, PUBLIC_KEY_BYTES);
  const signature = decodeBase64ToExactBytes(signatureB64, SIGNATURE_BYTES);
  if (!publicKey || !signature) return false;
  try {
    return ed25519.verify(
      signature,
      transcriptFor({ role: "listener", listener, dialerSigningKeyB64 }),
      publicKey,
      { zip215: false },
    );
  } catch {
    // noble throws on bytes that are not a curve point.
    return false;
  }
}

function transcriptFor(input: {
  role: "listener" | "dialer";
  listener: ProvedListener;
  dialerSigningKeyB64: string;
}): Uint8Array {
  const { role, listener, dialerSigningKeyB64 } = input;
  return buildHostAuthTranscript({
    role,
    serverId: listener.serverId,
    listenerX25519KeyB64: listener.x25519KeyB64,
    listenerSigningKeyB64: listener.signingKeyB64,
    dialerSigningKeyB64,
    dialerNonce: listener.dialerNonce,
    listenerNonce: listener.listenerNonce,
  });
}
