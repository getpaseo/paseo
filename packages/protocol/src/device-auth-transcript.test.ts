import { describe, expect, it } from "vitest";
import {
  buildDeviceAuthTranscript,
  buildHostAuthTranscript,
  DEVICE_AUTH_TRANSCRIPT_PREFIX,
} from "./device-auth-transcript.js";

describe("device auth transcript", () => {
  it("is the NUL-separated prefix, server id, daemon key and nonce", () => {
    const transcript = buildDeviceAuthTranscript({
      serverId: "srv_1",
      daemonPublicKeyB64: "a2V5",
      nonce: "bm9uY2U=",
    });

    expect(DEVICE_AUTH_TRANSCRIPT_PREFIX).toBe("paseo-device-auth/1");
    expect(Array.from(transcript)).toEqual(
      Array.from(new TextEncoder().encode("paseo-device-auth/1\0srv_1\0a2V5\0bm9uY2U=")),
    );
  });
});

describe("host auth transcript", () => {
  it.each(["listener", "dialer"] as const)("binds the %s to both keys and both nonces", (role) => {
    const transcript = buildHostAuthTranscript({
      role,
      serverId: "srv_1",
      listenerX25519KeyB64: "eDI1NTE5",
      listenerSigningKeyB64: "bGlzdGVuZXI=",
      dialerSigningKeyB64: "ZGlhbGVy",
      dialerNonce: "ZG4=",
      listenerNonce: "bG4=",
    });

    expect(new TextDecoder().decode(transcript)).toBe(
      `paseo-host-auth/1\0${role}\0srv_1\0eDI1NTE5\0bGlzdGVuZXI=\0ZGlhbGVy\0ZG4=\0bG4=`,
    );
  });
});
