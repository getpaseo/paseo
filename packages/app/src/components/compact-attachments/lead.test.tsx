// @vitest-environment jsdom
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentMetadata } from "@/attachments/types";
import { AttachmentLeadView } from "./lead";

const capturedImages: Array<Record<string, unknown>> = [];

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) =>
      typeof factory === "function" ? factory({ colors: { surface2: "#222" } }) : factory,
  },
}));

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  const Image = (props: Record<string, unknown>) => {
    capturedImages.push(props);
    return React.createElement("img", {
      "data-testid": "attachment-lead-image",
      src: (props.source as { uri?: string } | undefined)?.uri,
    });
  };
  return { ...actual, Image };
});

vi.mock("@/attachments/use-attachment-preview-url", () => ({
  useAttachmentPreviewUrl: () => ({ status: "ready", url: "file:///tmp/photo.png" }),
}));

const imageMetadata: AttachmentMetadata = {
  id: "img-1",
  mimeType: "image/png",
  storageType: "native-file",
  storageKey: "/tmp/photo.png",
  fileName: "photo.png",
  byteSize: 128,
  createdAt: 1,
};

const imageLead = { type: "image", metadata: imageMetadata } as const;

afterEach(() => {
  cleanup();
  capturedImages.length = 0;
});

describe("AttachmentLeadView", () => {
  it("renders attachment thumbnails with cover resizeMode and rounded overflow clipping", () => {
    render(<AttachmentLeadView lead={imageLead} size={36} radius={6} />);

    expect(capturedImages).toHaveLength(1);
    const props = capturedImages[0]!;
    expect(props.resizeMode).toBe("cover");
    expect(props.source).toEqual({ uri: "file:///tmp/photo.png" });
    const flatStyle = Object.assign(
      {},
      ...(Array.isArray(props.style) ? props.style : [props.style]),
    );
    expect(flatStyle).toMatchObject({
      width: 36,
      height: 36,
      borderRadius: 6,
      overflow: "hidden",
    });
  });
});
