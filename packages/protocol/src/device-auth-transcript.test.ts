import { describe, expect, it } from "vitest";
import {
  buildDeviceAuthTranscript,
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
