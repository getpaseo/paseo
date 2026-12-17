// @vitest-environment jsdom

import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FileVideoPreview } from "./video-preview.web";

describe("FileVideoPreview on web", () => {
  afterEach(cleanup);

  it("plays the file inline with native controls", () => {
    const view = render(<FileVideoPreview uri="paseo://file/clip.mp4" testID="preview" />);

    const video = view.getByTestId("preview");
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe("paseo://file/clip.mp4");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
  });

  it("reloads in a new element when the uri changes", () => {
    const view = render(<FileVideoPreview uri="paseo://file/first.mp4" testID="preview" />);
    const first = view.getByTestId("preview");

    view.rerender(<FileVideoPreview uri="paseo://file/second.webm" testID="preview" />);
    const second = view.getByTestId("preview");

    expect(second).not.toBe(first);
    expect(second.getAttribute("src")).toBe("paseo://file/second.webm");
  });

  it("replaces the video with a status when playback fails", () => {
    const view = render(<FileVideoPreview uri="paseo://file/interview.mov" testID="preview" />);
    fireEvent.error(view.getByTestId("preview"));

    const preview = within(view.container);
    expect(preview.queryByTestId("preview")).toBeNull();
    const status = preview.getByRole("status");
    expect(within(status).getByText("panels.file.videoPlaybackUnsupported")).toBeTruthy();
  });

  it("starts clean on a new uri after a failure", () => {
    const view = render(<FileVideoPreview uri="paseo://file/interview.mov" testID="preview" />);
    fireEvent.error(view.getByTestId("preview"));
    expect(within(view.container).queryByRole("status")).not.toBeNull();

    view.rerender(<FileVideoPreview uri="paseo://file/clip.mp4" testID="preview" />);
    expect(within(view.container).queryByRole("status")).toBeNull();
    expect(view.getByTestId("preview").getAttribute("src")).toBe("paseo://file/clip.mp4");
  });
});
