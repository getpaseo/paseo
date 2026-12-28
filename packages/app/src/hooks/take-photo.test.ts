import { describe, expect, it } from "vitest";
import type { PhotoCapture } from "@/photo-capture";
import { takePhotoOrOfferSettings } from "./take-photo";

const IMAGE = {
  source: { kind: "file_uri", uri: "file:///cache/photo.jpg" },
  mimeType: "image/jpeg",
  fileName: "photo.jpg",
} as const;

async function takePhoto(capture: PhotoCapture, input: { acceptsSettings: boolean }) {
  const shown: string[] = [];
  const images = await takePhotoOrOfferSettings({
    capturePhoto: async () => capture,
    confirmOpenSettings: async () => {
      shown.push("denied alert");
      return input.acceptsSettings;
    },
    openSettings: async () => {
      shown.push("system settings");
    },
  });
  return { images, shown };
}

describe("takePhotoOrOfferSettings", () => {
  it("returns the photo", async () => {
    expect(await takePhoto({ status: "taken", image: IMAGE }, { acceptsSettings: false })).toEqual({
      images: [IMAGE],
      shown: [],
    });
  });

  it("returns nothing when the user leaves the camera", async () => {
    expect(await takePhoto({ status: "cancelled" }, { acceptsSettings: false })).toEqual({
      images: null,
      shown: [],
    });
  });

  it("opens system settings from the denied alert", async () => {
    expect(await takePhoto({ status: "denied" }, { acceptsSettings: true })).toEqual({
      images: null,
      shown: ["denied alert", "system settings"],
    });
  });

  it("stays in the chat when the denied alert is cancelled", async () => {
    expect(await takePhoto({ status: "denied" }, { acceptsSettings: false })).toEqual({
      images: null,
      shown: ["denied alert"],
    });
  });
});
