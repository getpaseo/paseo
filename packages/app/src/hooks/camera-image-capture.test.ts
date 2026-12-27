import { describe, expect, it } from "vitest";
import {
  captureImageWithCamera,
  supportsCameraCapture,
  type CameraCaptureAdapter,
  type CameraCaptureResult,
} from "./camera-image-capture";
import {
  normalizePickedImageAssetsWith,
  type ExpoImagePickerAssetLike,
  type RenderPickedImageOptions,
} from "./picked-image-normalizer";

const capturedAsset: ExpoImagePickerAssetLike = {
  uri: "file:///cache/ImagePicker/capture.jpg",
  mimeType: "image/jpeg",
  fileName: "capture.jpg",
};

const fullSizeAsset: ExpoImagePickerAssetLike = { ...capturedAsset, width: 3024, height: 4032 };

interface RenderCall {
  uri: string;
  options: RenderPickedImageOptions;
}

function fakeCameraAdapter(input: {
  permissionGranted: boolean;
  pendingResult?: CameraCaptureResult | null;
  cameraResult: CameraCaptureResult;
}): CameraCaptureAdapter & { calls: string[]; renders: RenderCall[] } {
  const calls: string[] = [];
  const renders: RenderCall[] = [];
  async function render(uri: string, options: RenderPickedImageOptions) {
    renders.push({ uri, options });
    return "file:///cache/ImageManipulator/shrunk.jpg";
  }
  return {
    calls,
    renders,
    ensureCameraPermission: async () => {
      calls.push("ensureCameraPermission");
      return input.permissionGranted;
    },
    getPendingResult: async () => {
      calls.push("getPendingResult");
      return input.pendingResult ?? null;
    },
    launchCamera: async () => {
      calls.push("launchCamera");
      return input.cameraResult;
    },
    normalizeAssets: async (assets, options) => {
      calls.push("normalizeAssets");
      return normalizePickedImageAssetsWith(assets, render, options);
    },
  };
}

describe("captureImageWithCamera", () => {
  it("returns the captured photo as an image attachment input", async () => {
    const adapter = fakeCameraAdapter({
      permissionGranted: true,
      cameraResult: { canceled: false, assets: [capturedAsset] },
    });

    const result = await captureImageWithCamera(adapter);

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImagePicker/capture.jpg" },
        mimeType: "image/jpeg",
        fileName: "capture.jpg",
      },
    ]);
    expect(adapter.calls).toEqual([
      "ensureCameraPermission",
      "getPendingResult",
      "launchCamera",
      "normalizeAssets",
    ]);
  });

  it("does not open the camera when permission is denied", async () => {
    const adapter = fakeCameraAdapter({
      permissionGranted: false,
      cameraResult: { canceled: false, assets: [capturedAsset] },
    });

    const result = await captureImageWithCamera(adapter);

    expect(result).toBeNull();
    expect(adapter.calls).toEqual(["ensureCameraPermission"]);
  });

  it("returns null when the user cancels the camera", async () => {
    const adapter = fakeCameraAdapter({
      permissionGranted: true,
      cameraResult: { canceled: true },
    });

    const result = await captureImageWithCamera(adapter);

    expect(result).toBeNull();
    expect(adapter.calls).toEqual(["ensureCameraPermission", "getPendingResult", "launchCamera"]);
  });

  it("recovers a photo taken before the app was restarted instead of reopening the camera", async () => {
    const adapter = fakeCameraAdapter({
      permissionGranted: true,
      pendingResult: { canceled: false, assets: [capturedAsset] },
      cameraResult: { canceled: true },
    });

    const result = await captureImageWithCamera(adapter);

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImagePicker/capture.jpg" },
        mimeType: "image/jpeg",
        fileName: "capture.jpg",
      },
    ]);
    expect(adapter.calls).toEqual([
      "ensureCameraPermission",
      "getPendingResult",
      "normalizeAssets",
    ]);
  });

  it.each([
    { from: "the camera", pendingResult: null },
    { from: "a restarted app", pendingResult: { canceled: false, assets: [fullSizeAsset] } },
  ] as const)("shrinks a full-size photo from $from before attaching it", async (photo) => {
    const adapter = fakeCameraAdapter({
      permissionGranted: true,
      pendingResult: photo.pendingResult,
      cameraResult: { canceled: false, assets: [fullSizeAsset] },
    });

    const result = await captureImageWithCamera(adapter);

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/shrunk.jpg" },
        mimeType: "image/jpeg",
        fileName: "capture.jpg",
      },
    ]);
    expect(adapter.renders).toEqual([
      {
        uri: "file:///cache/ImagePicker/capture.jpg",
        options: { format: "jpeg", compress: 0.85, resize: { height: 2000 } },
      },
    ]);
  });
});

describe("supportsCameraCapture", () => {
  it.each(["ios", "android"])("offers the camera on %s", (os) => {
    expect(supportsCameraCapture({ os, isFdroidBuild: false })).toBe(true);
  });

  // The GPUI desktop app is native too, and reports the operating system it runs on.
  it.each(["macos", "linux", "windows", "web"])("does not offer the camera on %s", (os) => {
    expect(supportsCameraCapture({ os, isFdroidBuild: false })).toBe(false);
  });

  it("does not offer the camera on F-Droid builds", () => {
    expect(supportsCameraCapture({ os: "android", isFdroidBuild: true })).toBe(false);
  });
});
