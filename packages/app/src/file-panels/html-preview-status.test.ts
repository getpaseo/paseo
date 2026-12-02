import { describe, expect, it } from "vitest";
import {
  type HtmlPreviewEvent,
  type HtmlPreviewStatus,
  initialHtmlPreviewStatus,
  MAX_PROBLEM_LENGTH,
  MAX_PROBLEMS,
  nextHtmlPreviewStatus,
  DROPPED_MESSAGE_KEY,
  PROBLEM_MESSAGE_KEY,
  previewEventFromMessage,
} from "./html-preview-status";

const EVENTS: HtmlPreviewEvent[] = [
  { type: "loadEnd" },
  { type: "loadError", description: "net::ERR_FAILED" },
  { type: "renderProcessGone", didCrash: true },
  { type: "renderProcessGone", didCrash: false },
  { type: "problem", message: "Uncaught TypeError: x is null" },
  { type: "problem", message: "   " },
  { type: "dropped", count: 3 },
  { type: "dropped", count: 1 },
  { type: "reload" },
];

function* sequences(length: number): Generator<HtmlPreviewEvent[]> {
  if (length === 0) {
    yield [];
    return;
  }
  for (const prefix of sequences(length - 1)) {
    for (const event of EVENTS) yield [...prefix, event];
  }
}

function run(events: HtmlPreviewEvent[]): HtmlPreviewStatus {
  return events.reduce(nextHtmlPreviewStatus, initialHtmlPreviewStatus);
}

describe("nextHtmlPreviewStatus", () => {
  it("keeps its rules after every step of every sequence up to four events", () => {
    for (const events of sequences(4)) {
      let status = initialHtmlPreviewStatus;
      for (const event of events) {
        const before = status;
        status = nextHtmlPreviewStatus(status, event);
        expect(status.problems.length).toBeLessThanOrEqual(MAX_PROBLEMS);
        if (event.type === "reload") {
          expect(status).toEqual({
            ...initialHtmlPreviewStatus,
            generation: before.generation + 1,
          });
          continue;
        }
        expect(status.generation).toBe(before.generation);
        // The count of problems beyond the list only grows until the next reload.
        expect(status.droppedProblems).toBeGreaterThanOrEqual(before.droppedProblems);
        // A renderer that is gone stays gone until the user reloads.
        if (event.type === "renderProcessGone" || before.phase === "stopped")
          expect(status.phase).toBe("stopped");
        // A failed load is never reported as shown.
        if (before.phase === "failed")
          expect(status.phase === "failed" || status.phase === "stopped").toBe(true);
        if (event.type === "loadEnd" && before.phase === "loading")
          expect(status.phase).toBe("shown");
      }
    }
  });

  it("names the renderer's end and the load failure", () => {
    expect(run([{ type: "renderProcessGone", didCrash: true }])).toMatchObject({
      phase: "stopped",
      crashed: true,
    });
    expect(run([{ type: "renderProcessGone", didCrash: false }])).toMatchObject({
      phase: "stopped",
      crashed: false,
    });
    expect(run([{ type: "loadError", description: "net::ERR_OUT_OF_MEMORY" }])).toMatchObject({
      phase: "failed",
      failure: "net::ERR_OUT_OF_MEMORY",
    });
  });

  it("keeps the first problems, clipped, and counts the rest", () => {
    const long = "x".repeat(MAX_PROBLEM_LENGTH * 2);
    const status = run(
      Array.from({ length: MAX_PROBLEMS + 5 }, () => ({ type: "problem", message: long })),
    );
    expect(status.problems).toHaveLength(MAX_PROBLEMS);
    expect(status.problems[0]?.text).toHaveLength(MAX_PROBLEM_LENGTH);
    expect(status.droppedProblems).toBe(5);
    expect(status.phase).toBe("loading");
  });
});

describe("previewEventFromMessage", () => {
  it("reads only the page's problem and count reports", () => {
    expect(previewEventFromMessage(JSON.stringify({ [PROBLEM_MESSAGE_KEY]: "boom" }))).toEqual({
      type: "problem",
      message: "boom",
    });
    expect(previewEventFromMessage(JSON.stringify({ [DROPPED_MESSAGE_KEY]: 7 }))).toEqual({
      type: "dropped",
      count: 7,
    });
    expect(previewEventFromMessage(JSON.stringify({ other: "boom" }))).toBeNull();
    expect(previewEventFromMessage(JSON.stringify({ [PROBLEM_MESSAGE_KEY]: 4 }))).toBeNull();
    expect(previewEventFromMessage(JSON.stringify({ [DROPPED_MESSAGE_KEY]: -1 }))).toBeNull();
    expect(previewEventFromMessage(JSON.stringify({ [DROPPED_MESSAGE_KEY]: 1.5 }))).toBeNull();
    expect(previewEventFromMessage(JSON.stringify({ [DROPPED_MESSAGE_KEY]: "7" }))).toBeNull();
    expect(previewEventFromMessage("not json")).toBeNull();
    expect(previewEventFromMessage("null")).toBeNull();
    expect(
      previewEventFromMessage(
        JSON.stringify({ [PROBLEM_MESSAGE_KEY]: "x".repeat(MAX_PROBLEM_LENGTH * 20) }),
      ),
    ).toBeNull();
  });
});
