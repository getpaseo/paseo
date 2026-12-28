import { describe, expect, it } from "vitest";
import { capturePhotoWith, type CameraPhoto, type SystemCamera } from "./capture";

interface FakeCamera extends SystemCamera {
  opened: boolean;
  /** Pixel size of each JPEG the camera saved, by URI. */
  saved: Map<string, { width: number; height: number }>;
}

function fakeCamera(input: { granted: boolean; photo: CameraPhoto | null }): FakeCamera {
  const camera: FakeCamera = {
    opened: false,
    saved: new Map(),
    requestAccess: async () => input.granted,
    takePhoto: async () => {
      camera.opened = true;
      return input.photo;
    },
    saveJpeg: async (uri, size) => {
      if (!input.photo || uri !== input.photo.uri) throw new Error(`No photo at ${uri}`);
      const { width, height } = input.photo;
      let scale = 1;
      if (size) scale = "width" in size ? size.width / width : size.height / height;
      const savedUri = `file:///cache/saved-${camera.saved.size + 1}.jpg`;
      camera.saved.set(savedUri, {
        width: Math.round(width * scale),
        height: Math.round(height * scale),
      });
      return savedUri;
    },
  };
  return camera;
}

async function savedSize(photo: CameraPhoto) {
  const camera = fakeCamera({ granted: true, photo });
  const capture = await capturePhotoWith(camera);
  if (capture.status !== "taken" || capture.image.source.kind !== "file_uri") {
    throw new Error("Expected a saved photo");
  }
  return camera.saved.get(capture.image.source.uri);
}

describe("capturePhotoWith", () => {
  it("returns the photo as a JPEG", async () => {
    const camera = fakeCamera({
      granted: true,
      photo: { uri: "file:///camera/photo.jpeg", width: 1600, height: 1200 },
    });

    expect(await capturePhotoWith(camera)).toEqual({
      status: "taken",
      image: {
        source: { kind: "file_uri", uri: "file:///cache/saved-1.jpg" },
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
      },
    });
  });

  it.each([
    ["a 50 megapixel portrait photo", { width: 6144, height: 8160 }, { width: 1506, height: 2000 }],
    ["a landscape photo", { width: 4032, height: 3024 }, { width: 2000, height: 1500 }],
    ["a photo already at the limit", { width: 2000, height: 1500 }, { width: 2000, height: 1500 }],
  ])("fits %s within 2000 px", async (_name, photo, expected) => {
    expect(await savedSize({ uri: "file:///camera/photo.jpeg", ...photo })).toEqual(expected);
  });

  it("reports a cancelled camera", async () => {
    const camera = fakeCamera({ granted: true, photo: null });

    expect(await capturePhotoWith(camera)).toEqual({ status: "cancelled" });
  });

  it("reports denied access without opening the camera", async () => {
    const camera = fakeCamera({ granted: false, photo: null });

    expect(await capturePhotoWith(camera)).toEqual({ status: "denied" });
    expect(camera.opened).toBe(false);
  });
});
