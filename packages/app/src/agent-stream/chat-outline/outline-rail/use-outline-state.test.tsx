/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createActivePromptPublisher } from "../model";
import { buildOutline } from "./ticks";
import { useIsReadingWithin } from "./use-outline-state";

afterEach(cleanup);

it("re-renders only the two ticks that change while the chat scrolls", () => {
  const prompts = Array.from({ length: 150 }, (_, index) => ({
    seq: index + 1,
    timestamp: new Date(Date.UTC(2026, 11, 7, 9, index)).toISOString(),
    preview: `Prompt ${index + 1}`,
  }));
  const outline = buildOutline(prompts);
  const activePrompt = createActivePromptPublisher();
  activePrompt.publish(1);
  const renders = outline.ticks.map(() => 0);
  const ticks = outline.ticks.map((tick) =>
    renderHook(() => {
      renders[tick.index]! += 1;
      return useIsReadingWithin(outline, activePrompt, tick.start, tick.end);
    }),
  );
  const rendered = () => renders.flatMap((count, index) => (count > 0 ? [index] : []));
  expect(ticks.flatMap((tick, index) => (tick.result.current ? [index] : []))).toEqual([0]);

  renders.fill(0);
  act(() => activePrompt.publish(2));
  expect(rendered()).toEqual([]);

  act(() => activePrompt.publish(32));
  expect(rendered()).toEqual([0, 5]);
  expect(ticks.flatMap((tick, index) => (tick.result.current ? [index] : []))).toEqual([5]);
});
