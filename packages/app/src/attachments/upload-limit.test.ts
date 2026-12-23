import { describe, expect, it } from "vitest";
import { assertUploadSize, getUploadMaxBytes, RELAY_UPLOAD_MAX_BYTES } from "./upload-limit";

function upload(size: number, maxBytes: number | null) {
  return () => assertUploadSize({ fileName: "video.mp4", size, maxBytes });
}

describe("upload size", () => {
  it("says an oversized file hit the relay limit and how to get around it", () => {
    expect(upload(RELAY_UPLOAD_MAX_BYTES + 1, RELAY_UPLOAD_MAX_BYTES)).toThrow(
      "video.mp4 is over the 50MB relay upload limit. Use a direct or Tailscale connection for larger uploads.",
    );
  });

  it("accepts a file at the limit", () => {
    expect(upload(RELAY_UPLOAD_MAX_BYTES, RELAY_UPLOAD_MAX_BYTES)).not.toThrow();
  });

  it("accepts any size on a connection with no limit", () => {
    expect(upload(RELAY_UPLOAD_MAX_BYTES + 1, null)).not.toThrow();
  });
});

describe("upload limit", () => {
  it("applies only to a relayed client", () => {
    expect(getUploadMaxBytes({ isRelayed: true })).toBe(RELAY_UPLOAD_MAX_BYTES);
    expect(getUploadMaxBytes({ isRelayed: false })).toBeNull();
  });
});
