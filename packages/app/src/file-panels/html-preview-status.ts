// What the native HTML preview knows about the page it shows. A WebView that fails
// draws nothing, so every failure it can report becomes state the pane shows: the
// page still loading, the renderer gone, the document failing to load, and the
// script errors and policy refusals the page itself raised.

export interface PreviewProblem {
  /** Counts up from 0 per load, so a problem keeps its identity while the list grows. */
  id: number;
  text: string;
}

export interface HtmlPreviewStatus {
  phase: "loading" | "shown" | "stopped" | "failed";
  /** Set when phase is "stopped": true when the renderer crashed, false when the system ended it. */
  crashed: boolean;
  /** Set when phase is "failed": the WebView's own description of the load failure. */
  failure: string | null;
  /** Problems the page raised, oldest first, at most MAX_PROBLEMS, each at most MAX_PROBLEM_LENGTH. */
  problems: PreviewProblem[];
  /** Problems beyond MAX_PROBLEMS, counted but not kept. */
  droppedProblems: number;
  /** Bumped by "reload" so the pane mounts a fresh WebView. */
  generation: number;
}

export type HtmlPreviewEvent =
  | { type: "loadEnd" }
  | { type: "loadError"; description: string }
  | { type: "renderProcessGone"; didCrash: boolean }
  | { type: "problem"; message: string }
  | { type: "reload" };

export const MAX_PROBLEMS = 20;
export const MAX_PROBLEM_LENGTH = 300;

export const initialHtmlPreviewStatus: HtmlPreviewStatus = {
  phase: "loading",
  crashed: false,
  failure: null,
  problems: [],
  droppedProblems: 0,
  generation: 0,
};

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_PROBLEM_LENGTH ? `${flat.slice(0, MAX_PROBLEM_LENGTH - 1)}…` : flat;
}

export function nextHtmlPreviewStatus(
  status: HtmlPreviewStatus,
  event: HtmlPreviewEvent,
): HtmlPreviewStatus {
  switch (event.type) {
    case "reload":
      return { ...initialHtmlPreviewStatus, generation: status.generation + 1 };
    case "loadEnd":
      // A load that ends after the renderer died or the load failed does not bring the page back.
      return status.phase === "loading" ? { ...status, phase: "shown" } : status;
    case "loadError":
      if (status.phase === "stopped") return status;
      return { ...status, phase: "failed", failure: clip(event.description) || "unknown error" };
    case "renderProcessGone":
      return { ...status, phase: "stopped", crashed: event.didCrash };
    case "problem": {
      const message = clip(event.message);
      if (!message) return status;
      if (status.problems.length >= MAX_PROBLEMS)
        return { ...status, droppedProblems: status.droppedProblems + 1 };
      return {
        ...status,
        problems: [...status.problems, { id: status.problems.length, text: message }],
      };
    }
  }
}

/** The key a problem message from the page carries, so other messages the page posts are ignored. */
export const PROBLEM_MESSAGE_KEY = "paseoPreviewProblem";

/** Reads a message the page posted; anything but a problem report is ignored. */
export function problemFromMessage(data: string): string | null {
  if (data.length > 10 * MAX_PROBLEM_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null) return null;
    const value = (parsed as Record<string, unknown>)[PROBLEM_MESSAGE_KEY];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Placed as the document's first script (see withPreviewCsp), it reports what the page cannot do: uncaught
 * errors, rejected promises, and requests the preview's policy refuses (a fetch of a
 * data: URL, a remote image). The page can post the same message itself, which only
 * puts its own text in its own problem list.
 */
export const REPORT_PROBLEMS_SCRIPT = `(function () {
  var post = function (message) {
    try {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ ${PROBLEM_MESSAGE_KEY}: String(message).slice(0, ${MAX_PROBLEM_LENGTH}) }));
      }
    } catch (e) {}
  };
  window.addEventListener("error", function (event) {
    if (event.target && event.target !== window) {
      post("Could not load " + (event.target.src || event.target.href || event.target.tagName));
      return;
    }
    var where = event.filename ? " (line " + event.lineno + ")" : "";
    post((event.message || "Script error") + where);
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    post("Unhandled rejection: " + (reason && reason.message ? reason.message : String(reason)));
  });
  document.addEventListener("securitypolicyviolation", function (event) {
    post("Blocked by the preview: " + event.effectiveDirective + " " + (event.blockedURI || "inline"));
  });
})();`;
