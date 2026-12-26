export const DEVICE_AUTH_TRANSCRIPT_PREFIX = "paseo-device-auth/1";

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
