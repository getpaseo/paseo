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
  /** Problems beyond MAX_PROBLEMS, counted but not kept. The page counts its own, repeats included. */
  droppedProblems: number;
  /** Bumped by "reload" so the pane mounts a fresh WebView. */
  generation: number;
}

export type HtmlPreviewEvent =
  | { type: "loadEnd" }
  | { type: "loadError"; description: string }
  | { type: "renderProcessGone"; didCrash: boolean }
  | { type: "problem"; message: string }
  | { type: "dropped"; count: number }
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
    case "dropped":
      // The page reports its running total, so a late or repeated report never lowers the count.
      return event.count > status.droppedProblems
        ? { ...status, droppedProblems: event.count }
        : status;
  }
}

/** The keys of the two messages the page sends, so other messages the page posts are ignored. */
export const PROBLEM_MESSAGE_KEY = "paseoPreviewProblem";
export const DROPPED_MESSAGE_KEY = "paseoPreviewDropped";

/** How long the page gathers problems beyond the list before it reports their count. */
export const DROPPED_REPORT_DELAY_MS = 1000;

/** Reads a message the page posted; anything but a problem report is ignored. */
export function previewEventFromMessage(
  data: string,
): Extract<HtmlPreviewEvent, { type: "problem" | "dropped" }> | null {
  if (data.length > 10 * MAX_PROBLEM_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const message = record[PROBLEM_MESSAGE_KEY];
    if (typeof message === "string") return { type: "problem", message };
    const count = record[DROPPED_MESSAGE_KEY];
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
      return { type: "dropped", count };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Placed as the document's first script (see withPreviewCsp), it reports what the page cannot do: uncaught
 * errors, rejected promises, and requests the preview's policy refuses (a fetch of a
 * data: URL, a remote image). The page can post the same messages itself, which only
 * puts its own text in its own problem list.
 *
 * A page can fail on every frame, so the page does the throttling: a problem already in the
 * list is not sent again, and past MAX_PROBLEMS only a running count goes out, at most once per
 * DROPPED_REPORT_DELAY_MS.
 */
export const REPORT_PROBLEMS_SCRIPT = `(function () {
  var listed = {};
  var listedCount = 0;
  var dropped = 0;
  var droppedTimer = null;
  var post = function (payload) {
    try {
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    } catch (e) {}
  };
  var report = function (message) {
    var text = String(message).slice(0, ${MAX_PROBLEM_LENGTH});
    if (Object.prototype.hasOwnProperty.call(listed, text)) return;
    if (listedCount < ${MAX_PROBLEMS}) {
      listed[text] = true;
      listedCount += 1;
      post({ ${PROBLEM_MESSAGE_KEY}: text });
      return;
    }
    dropped += 1;
    if (droppedTimer === null) {
      droppedTimer = setTimeout(function () {
        droppedTimer = null;
        post({ ${DROPPED_MESSAGE_KEY}: dropped });
      }, ${DROPPED_REPORT_DELAY_MS});
    }
  };
  window.addEventListener("error", function (event) {
    if (!(event instanceof ErrorEvent)) {
      report("Could not load " + (event.target.src || event.target.href || event.target.tagName));
      return;
    }
    var where = event.filename ? " (line " + event.lineno + ")" : "";
    report((event.message || "Script error") + where);
  }, true);
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    report("Unhandled rejection: " + (reason && reason.message ? reason.message : String(reason)));
  });
  document.addEventListener("securitypolicyviolation", function (event) {
    report("Blocked by the preview: " + event.effectiveDirective + " " + (event.blockedURI || "inline"));
  });
})();`;
