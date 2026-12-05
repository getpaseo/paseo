// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VideoSurface } from "./video-surface.web";

describe("VideoSurface on web", () => {
  it("renders a native controlled video element for the local URL", () => {
    const view = render(<VideoSurface url="blob:video" testID="video-preview" />);
    const video = view.getByTestId("video-preview");

    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe("blob:video");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
  });
});
