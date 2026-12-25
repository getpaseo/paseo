import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLeaveModel, type LeaveModel } from "./leave-model";

const DIRTY = { isDirty: true, title: "Discard changes?", message: "", confirmLabel: "Discard" };

let answers: Array<(discard: boolean) => void>;
let model: LeaveModel;

async function discard(): Promise<void> {
  answers.at(-1)?.(true);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  model = createLeaveModel(() => new Promise((resolve) => answers.push(resolve)));
  model.declare(DIRTY);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an approved leave", () => {
  it("is not asked about again when the navigator's dispatch arrives late", async () => {
    const replay = vi.fn();
    // `router.back()` only queues; the navigator hears of it after a later render.
    model.confirmLeave(() => {});
    await discard();
    await vi.advanceTimersByTimeAsync(1_999);

    model.removalRequested(replay);

    expect(replay).toHaveBeenCalledOnce();
    expect(answers).toHaveLength(1);
  });

  it("is not asked about again after browser Back was answered", async () => {
    const answered = model.browserBack.confirmDiscard();
    await discard();
    const replay = vi.fn();

    expect(await answered).toBe(true);
    expect(model.browserBack.isDirty()).toBe(false);
    model.removalRequested(replay);
    expect(replay).toHaveBeenCalledOnce();
    expect(answers).toHaveLength(1);
  });

  it.each([
    ["the removal it was given to used it up", () => model.removalRequested(() => {})],
    ["the page left the front", () => model.leftFront()],
    ["nothing navigated in time", () => vi.advanceTimersByTime(2_000)],
    [
      "the draft became clean and was edited again",
      () => {
        model.declare({ ...DIRTY, isDirty: false });
        model.declare(DIRTY);
      },
    ],
    [
      "the page was replaced",
      () => {
        model.declare(null);
        model.declare(DIRTY);
      },
    ],
  ])("ends once %s", async (_event, end) => {
    model.leaveWithoutAsking(() => {});

    end();
    model.removalRequested(() => {});

    expect(answers).toHaveLength(1);
  });

  it("survives the page rewording its question", async () => {
    model.leaveWithoutAsking(() => {});

    model.declare({ ...DIRTY, title: "Verwerfen?" });

    expect(model.browserBack.isDirty()).toBe(false);
  });
});
