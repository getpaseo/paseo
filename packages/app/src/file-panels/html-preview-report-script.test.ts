// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DROPPED_MESSAGE_KEY,
  DROPPED_REPORT_DELAY_MS,
  MAX_PROBLEMS,
  PROBLEM_MESSAGE_KEY,
  REPORT_PROBLEMS_SCRIPT,
} from "./html-preview-status";

type PageWindow = Window &
  typeof globalThis & { ReactNativeWebView?: { postMessage(data: string): void } };

// The script runs joined onto one line in the preview (see withPreviewCsp), so it runs that way here.
const ONE_LINE_SCRIPT = REPORT_PROBLEMS_SCRIPT.replace(/\s*\n\s*/g, " ");

describe("REPORT_PROBLEMS_SCRIPT", () => {
  let frame: HTMLIFrameElement;
  let page: PageWindow;
  let posted: unknown[];

  beforeEach(() => {
    vi.useFakeTimers();
    // A page of its own per test, so no listeners carry over.
    frame = document.createElement("iframe");
    document.body.append(frame);
    page = frame.contentWindow as PageWindow;
    posted = [];
    page.ReactNativeWebView = { postMessage: (data) => posted.push(JSON.parse(data)) };
    new page.Function(ONE_LINE_SCRIPT)();
  });

  afterEach(() => {
    frame.remove();
    vi.useRealTimers();
  });

  const throwInPage = (message: string) =>
    page.dispatchEvent(
      new page.ErrorEvent("error", { message, filename: "about:blank", lineno: 3 }),
    );

  it("sends a problem once, however often the page raises it", () => {
    for (let index = 0; index < 100; index += 1) throwInPage("x is null");
    vi.advanceTimersByTime(DROPPED_REPORT_DELAY_MS * 5);

    expect(posted).toEqual([{ [PROBLEM_MESSAGE_KEY]: "x is null (line 3)" }]);
  });

  it("reports a resource that failed to load", () => {
    const image = page.document.createElement("img");
    image.src = "https://example.com/x.png";
    page.document.body.append(image);
    image.dispatchEvent(new page.Event("error"));

    expect(posted).toEqual([{ [PROBLEM_MESSAGE_KEY]: "Could not load https://example.com/x.png" }]);
  });

  it("past the list, sends only a running count, at most once per delay", () => {
    for (let index = 0; index < MAX_PROBLEMS + 50; index += 1) throwInPage(`error ${index}`);
    expect(posted).toHaveLength(MAX_PROBLEMS);

    vi.advanceTimersByTime(DROPPED_REPORT_DELAY_MS);
    expect(posted.slice(MAX_PROBLEMS)).toEqual([{ [DROPPED_MESSAGE_KEY]: 50 }]);

    throwInPage("error late");
    vi.advanceTimersByTime(DROPPED_REPORT_DELAY_MS);
    expect(posted.slice(MAX_PROBLEMS)).toEqual([
      { [DROPPED_MESSAGE_KEY]: 50 },
      { [DROPPED_MESSAGE_KEY]: 51 },
    ]);
  });
});
