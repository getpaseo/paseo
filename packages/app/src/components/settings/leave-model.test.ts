import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLeaveModel, type LeaveModel, type SettingsPage } from "./leave-model";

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

/** An approval given without a question: a page leaving after its own action. */
function leaveByItself(): void {
  model.cameToFront();
  model.openPage().leaveAfterOwnAction(() => {});
}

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
    leaveByItself();

    end();
    model.removalRequested(() => {});

    expect(answers).toHaveLength(1);
  });

  it("survives the page rewording its question", async () => {
    leaveByItself();

    model.declare({ ...DIRTY, title: "Verwerfen?" });

    expect(model.browserBack.isDirty()).toBe(false);
  });
});

describe("leaving after the page's own Save or Remove", () => {
  let leave: ReturnType<typeof vi.fn<() => void>>;
  let page: SettingsPage;

  /** The page's way back, which the Settings screen guards like every other leave. */
  const goBack = () => model.confirmLeave(leave);

  async function answer(shouldDiscard: boolean): Promise<void> {
    answers.at(-1)?.(shouldDiscard);
    await vi.advanceTimersByTimeAsync(0);
  }

  beforeEach(() => {
    leave = vi.fn<() => void>();
    model.cameToFront();
    page = model.openPage();
  });

  it("leaves at once, asking nothing, when the page is in front", () => {
    page.leaveAfterOwnAction(goBack);

    expect(leave).toHaveBeenCalledOnce();
    expect(answers).toHaveLength(0);
  });

  it("waits for the user to come back from another screen", () => {
    model.leftFront();

    page.leaveAfterOwnAction(goBack);
    expect(leave).not.toHaveBeenCalled();
    model.cameToFront();

    expect(leave).toHaveBeenCalledOnce();
    expect(answers).toHaveLength(0);
  });

  it("asks nothing when the screen is removed while the leave waits", () => {
    const replay = vi.fn();
    model.leftFront();
    page.leaveAfterOwnAction(goBack);

    model.removalRequested(replay);

    expect(replay).toHaveBeenCalledOnce();
    expect(answers).toHaveLength(0);
  });

  it("leaves once Cancel closes the open question", async () => {
    const elsewhere = vi.fn();
    model.confirmLeave(elsewhere);

    page.leaveAfterOwnAction(goBack);
    expect(leave).not.toHaveBeenCalled();
    await answer(false);

    expect(leave).toHaveBeenCalledOnce();
    expect(elsewhere).not.toHaveBeenCalled();
    expect(answers).toHaveLength(1);
  });

  it("goes where the user was going once they answer Discard", async () => {
    const elsewhere = vi.fn();
    model.confirmLeave(elsewhere);

    page.leaveAfterOwnAction(goBack);
    expect(elsewhere).not.toHaveBeenCalled();
    await answer(true);

    expect(elsewhere).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
  });

  it("leaves on the user's return when Discard opened a screen over the page", async () => {
    model.confirmLeave(() => {});
    page.leaveAfterOwnAction(goBack);
    await answer(true);

    model.leftFront();
    model.cameToFront();

    expect(leave).toHaveBeenCalledOnce();
  });

  it("waits for the user's return when the question closes over another screen", async () => {
    model.confirmLeave(() => {});
    page.leaveAfterOwnAction(goBack);
    model.leftFront();
    await answer(false);
    expect(leave).not.toHaveBeenCalled();

    model.cameToFront();

    expect(leave).toHaveBeenCalledOnce();
  });

  it("leaves once browser Back's Cancel has put the page's history entry back", async () => {
    const stayed = model.browserBack.confirmDiscard();

    page.leaveAfterOwnAction(goBack);
    await answer(false);

    expect(await stayed).toBe(false);
    // Navigating now would collide with the traversal that restores the entry.
    expect(leave).not.toHaveBeenCalled();
    model.browserBack.onStayed?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(leave).toHaveBeenCalledOnce();
  });

  it("waits for history too when it finishes just after browser Back's Cancel", async () => {
    const stayed = model.browserBack.confirmDiscard();
    await answer(false);
    expect(await stayed).toBe(false);

    page.leaveAfterOwnAction(goBack);
    expect(leave).not.toHaveBeenCalled();
    model.browserBack.onStayed?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(leave).toHaveBeenCalledOnce();
  });

  it("leaves once however often the screen comes to the front", () => {
    model.leftFront();
    page.leaveAfterOwnAction(goBack);

    model.cameToFront();
    model.leftFront();
    model.cameToFront();

    expect(leave).toHaveBeenCalledOnce();
  });

  it("drops the leave of a page that is gone", () => {
    model.leftFront();
    page.leaveAfterOwnAction(goBack);

    page.close();
    model.cameToFront();

    expect(leave).not.toHaveBeenCalled();
  });

  it("ignores an action that finishes after its page is gone", () => {
    page.close();

    page.leaveAfterOwnAction(goBack);

    expect(leave).not.toHaveBeenCalled();
  });

  it("keeps the leave of the page that replaced a closed one", () => {
    const next = model.openPage();
    model.leftFront();
    next.leaveAfterOwnAction(goBack);

    page.close();
    model.cameToFront();

    expect(leave).toHaveBeenCalledOnce();
  });
});
