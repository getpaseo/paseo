import { describe, expect, it, vi } from "vitest";
import { NativeComposerSuggestions } from "./native-composer-suggestions.js";

const started = (turnId: string) => ({ type: "turn_started" as const, provider: "codex", turnId });
const completed = (turnId: string) => ({
  type: "turn_completed" as const,
  provider: "codex",
  turnId,
});

describe("native composer suggestions", () => {
  it("samples once per successful turn and shares the call across readers", async () => {
    const sample = vi.fn(async () => "Run the tests");
    const enabledChanged = vi.fn();
    const controller = new NativeComposerSuggestions({ sample, enabledChanged });
    controller.observe(completed("unobserved"));
    expect(sample).not.toHaveBeenCalled();
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = controller.subscribe(first);
    const releaseSecond = controller.subscribe(second);
    controller.observe(started("a"));
    controller.observe(completed("a"));
    controller.observe(completed("a"));
    await Promise.resolve();
    expect(sample).toHaveBeenCalledExactlyOnceWith("a");
    expect(first).toHaveBeenLastCalledWith({ text: "Run the tests", sourceTurnId: "a" });
    expect(second).toHaveBeenLastCalledWith({ text: "Run the tests", sourceTurnId: "a" });
    releaseFirst();
    expect(controller.enabled).toBe(true);
    releaseSecond();
    controller.observe(completed("b"));
    expect(sample).toHaveBeenCalledTimes(1);
    expect(enabledChanged.mock.calls).toEqual([[true], [false]]);
  });

  it("discards late samples after another turn, cancellation, or removal of the last reader", async () => {
    for (const invalidate of ["new-turn", "cancel", "unsubscribe"] as const) {
      let resolve!: (value: string) => void;
      const controller = new NativeComposerSuggestions({
        sample: () =>
          new Promise<string>((done) => {
            resolve = done;
          }),
      });
      const receive = vi.fn();
      const release = controller.subscribe(receive);
      controller.observe(started("a"));
      controller.observe(completed("a"));
      if (invalidate === "new-turn") controller.observe(started("b"));
      else if (invalidate === "cancel")
        controller.observe({ type: "turn_canceled", provider: "codex" });
      else release();
      receive.mockClear();
      resolve("Stale suggestion");
      await Promise.resolve();
      expect(receive).not.toHaveBeenCalled();
      release();
    }
  });

  it("accepts Claude post-result text but suppresses invalid and stopped output", () => {
    const controller = new NativeComposerSuggestions();
    const receive = vi.fn();
    controller.subscribe(receive);
    controller.observe(started("a"));
    controller.accept("Too early");
    expect(receive).toHaveBeenLastCalledWith(null);
    controller.observe(completed("a"));
    controller.accept("  Explain the change  ");
    expect(receive).toHaveBeenLastCalledWith({ text: "Explain the change", sourceTurnId: "a" });
    receive.mockClear();
    controller.accept("NO_PREDICTION");
    controller.accept("x".repeat(1001));
    controller.accept(" ");
    expect(receive).not.toHaveBeenCalled();
    controller.close();
    receive.mockClear();
    controller.accept("After close");
    expect(receive).not.toHaveBeenCalled();
  });
});
