import { MAX_RELAY_UPLOAD_BYTES } from "@getpaseo/protocol/upload-limits";
import { describe, expect, it } from "vitest";
import { assertWithinUploadLimit, fileUploadLimit } from "./upload-limit";

describe("upload limit", () => {
  it("tells a relay user which connection takes a larger file", () => {
    const limit = fileUploadLimit({ crossesRelay: true });

    expect(() => assertWithinUploadLimit("video.mp4", MAX_RELAY_UPLOAD_BYTES + 1, limit)).toThrow(
      "video.mp4 is too large. Uploads over the relay are limited to 50MB. " +
        "Use a direct or Tailscale connection for larger files.",
    );
    expect(() => assertWithinUploadLimit("video.mp4", MAX_RELAY_UPLOAD_BYTES, limit)).not.toThrow();
  });

  it("limits nothing on a connection that does not cross the relay", () => {
    expect(fileUploadLimit({ crossesRelay: false })).toBeNull();
  });
});
