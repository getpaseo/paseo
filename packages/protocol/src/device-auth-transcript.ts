export const DEVICE_AUTH_TRANSCRIPT_PREFIX = "paseo-device-auth/1";

export const HOST_AUTH_TRANSCRIPT_PREFIX = "paseo-host-auth/1";

/**
 * The bytes a device signs to answer `hello.challenge`. The client signs them and the daemon
 * verifies them, so both import this one definition. Keep this module dependency-free: lean
 * clients load it at startup.
 */
export function buildDeviceAuthTranscript(input: {
  serverId: string;
  daemonPublicKeyB64: string;
  nonce: string;
}): Uint8Array {
  return new TextEncoder().encode(
    `${DEVICE_AUTH_TRANSCRIPT_PREFIX}\0${input.serverId}\0${input.daemonPublicKeyB64}\0${input.nonce}`,
  );
}

/**
 * The bytes each side of a host link signs. The role keeps one side's signature from being replayed
 * as the other's. Both of the listener's keys are in it, so a daemon cannot pass on a nonce it got
 * from another daemon, nor put its own Relay key in front of that daemon.
 */
export function buildHostAuthTranscript(input: {
  role: "listener" | "dialer";
  serverId: string;
  listenerX25519KeyB64: string;
  listenerSigningKeyB64: string;
  dialerSigningKeyB64: string;
  dialerNonce: string;
  listenerNonce: string;
}): Uint8Array {
  return new TextEncoder().encode(
    [
      HOST_AUTH_TRANSCRIPT_PREFIX,
      input.role,
      input.serverId,
      input.listenerX25519KeyB64,
      input.listenerSigningKeyB64,
      input.dialerSigningKeyB64,
      input.dialerNonce,
      input.listenerNonce,
    ].join("\0"),
  );
}
