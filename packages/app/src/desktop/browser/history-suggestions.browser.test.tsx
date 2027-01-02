import { afterEach, describe, expect, it } from "vitest";
import {
  attachBrowserHistoryRecording,
  browserProfileSlugFromPartition,
} from "./resident-webviews";
import type { BrowserHistoryRecorder } from "./history-store";
import type { BrowserHistoryRecordInput, BrowserHistoryTitleInput } from "@/desktop/host";

interface FakeWebviewState {
  url: string;
  title: string;
}

function createFakeWebview(): { element: HTMLElement; state: FakeWebviewState } {
  const element = document.createElement("webview") as HTMLElement & {
    getURL?: () => string;
    getTitle?: () => string;
  };
  const state: FakeWebviewState = { url: "about:blank", title: "" };
  element.getURL = () => state.url;
  element.getTitle = () => state.title;
  document.body.appendChild(element);
  return { element, state };
}

function navigateEvent(
  type: "did-navigate" | "did-navigate-in-page",
  url: string,
  extra: { isMainFrame?: boolean } = {},
): Event {
  const event = new Event(type);
  Object.assign(event, {
    url,
    httpResponseCode: 200,
    httpStatusText: "OK",
    isMainFrame: extra.isMainFrame ?? true,
    frameProcessId: 1,
    frameRoutingId: 1,
  });
  return event;
}

function titleEvent(title: string): Event {
  const event = new Event("page-title-updated");
  Object.assign(event, { title, explicitSet: true });
  return event;
}

function createFakeRecorder() {
  const recorded: BrowserHistoryRecordInput[] = [];
  const titles: BrowserHistoryTitleInput[] = [];
  const recorder: BrowserHistoryRecorder = {
    record: async (input) => {
      recorded.push(input);
      return {
        ok: true,
        entry: {
          profileSlug: input.profileSlug,
          url: input.url,
          title: input.title ?? "",
          visitedAt: "2026-12-27T10:00:00.000Z",
        },
      };
    },
    updateTitle: async (input) => {
      titles.push(input);
      return { ok: true, entry: null };
    },
  };
  return { recorder, recorded, titles };
}

const detachments: Array<() => void> = [];

afterEach(() => {
  for (const detach of detachments.splice(0)) detach();
  document.body.innerHTML = "";
});

describe("browser history recording from resident webview events", () => {
  it("records main-frame committed navigations for the attached profile only", () => {
    const { element, state } = createFakeWebview();
    const { recorder, recorded } = createFakeRecorder();
    detachments.push(
      attachBrowserHistoryRecording(element, { partition: "persist:paseo-profile-work", recorder }),
    );

    state.url = "https://example.com/a";
    state.title = "Example A";
    element.dispatchEvent(navigateEvent("did-navigate", state.url));

    expect(recorded).toEqual([
      { profileSlug: "work", url: "https://example.com/a", title: "Example A" },
    ]);
  });

  it("ignores subframe in-page navigations and non-recordable urls", () => {
    const { element, state } = createFakeWebview();
    const { recorder, recorded } = createFakeRecorder();
    detachments.push(
      attachBrowserHistoryRecording(element, { partition: "persist:paseo-profile-work", recorder }),
    );

    state.url = "https://example.com/frame";
    element.dispatchEvent(navigateEvent("did-navigate-in-page", state.url, { isMainFrame: false }));
    state.url = "about:blank";
    element.dispatchEvent(navigateEvent("did-navigate", "about:blank"));
    state.url = "paseo://app/settings";
    element.dispatchEvent(navigateEvent("did-navigate", "paseo://app/settings"));

    expect(recorded).toEqual([]);
  });

  it("routes the late page title to the last recorded url without a new navigation", () => {
    const { element, state } = createFakeWebview();
    const { recorder, recorded, titles } = createFakeRecorder();
    detachments.push(
      attachBrowserHistoryRecording(element, { partition: "persist:paseo-profile-work", recorder }),
    );

    state.url = "https://example.com/late";
    state.title = "";
    element.dispatchEvent(navigateEvent("did-navigate", state.url));
    element.dispatchEvent(titleEvent("Late Title"));

    expect(recorded).toEqual([{ profileSlug: "work", url: "https://example.com/late", title: "" }]);
    expect(titles).toEqual([
      { profileSlug: "work", url: "https://example.com/late", title: "Late Title" },
    ]);
  });

  it("derives the recording profile slug from the session partition", () => {
    expect(browserProfileSlugFromPartition("persist:paseo-browser")).toBe("default");
    expect(browserProfileSlugFromPartition("persist:paseo-profile-work")).toBe("work");
    expect(
      browserProfileSlugFromPartition("persist:paseo-browser-host-0123456789abcdef-profile-work"),
    ).toBe("work");
    expect(browserProfileSlugFromPartition(null)).toBe("default");
  });

  it("clears the recorded url on skipped navigations so late titles are ignored", () => {
    const { element, state } = createFakeWebview();
    const { recorder, recorded, titles } = createFakeRecorder();
    detachments.push(
      attachBrowserHistoryRecording(element, {
        partition: "persist:paseo-profile-work",
        recorder,
      }),
    );

    state.url = "https://example.com/real";
    element.dispatchEvent(navigateEvent("did-navigate", state.url));
    state.url = "about:blank";
    element.dispatchEvent(navigateEvent("did-navigate", "about:blank"));
    element.dispatchEvent(titleEvent("Blank Title"));

    expect(recorded).toHaveLength(1);
    expect(titles).toEqual([]);
  });

  it("replaces the previous recording when re-attached with a new partition", () => {
    const { element, state } = createFakeWebview();
    const first = createFakeRecorder();
    const second = createFakeRecorder();
    detachments.push(
      attachBrowserHistoryRecording(element, {
        partition: "persist:paseo-browser",
        recorder: first.recorder,
      }),
    );
    state.url = "https://example.com/one";
    element.dispatchEvent(navigateEvent("did-navigate", state.url));

    detachments.push(
      attachBrowserHistoryRecording(element, {
        partition: "persist:paseo-profile-work",
        recorder: second.recorder,
      }),
    );
    state.url = "https://example.com/two";
    element.dispatchEvent(navigateEvent("did-navigate", state.url));

    expect(first.recorded).toEqual([
      { profileSlug: "default", url: "https://example.com/one", title: "" },
    ]);
    expect(second.recorded).toEqual([
      { profileSlug: "work", url: "https://example.com/two", title: "" },
    ]);
  });
});
