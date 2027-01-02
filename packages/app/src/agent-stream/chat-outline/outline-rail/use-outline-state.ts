import { useCallback, useSyncExternalStore } from "react";
import type { ActivePromptSource } from "../model";
import type { OutlineInteraction, OutlineInteractionState } from "./interaction";
import type { Outline } from "./ticks";

/**
 * Reads one primitive from the interaction, so a component re-renders only when its own answer
 * changes. The rail and the list read the same state in one synchronous commit.
 */
export function useOutlineInteraction<Value extends string | number | boolean | null>(
  interaction: OutlineInteraction,
  select: (state: OutlineInteractionState) => Value,
): Value {
  const read = () => select(interaction.getState());
  return useSyncExternalStore(interaction.subscribe, read, read);
}

/** Whether the prompt being read is in `[start, end)`. Re-renders the caller only on a change. */
export function useIsReadingWithin(
  { indexOfSeq }: Outline,
  activePrompt: ActivePromptSource,
  start: number,
  end: number,
): boolean {
  const read = useCallback(() => {
    const index = indexOfSeq(activePrompt.getActiveSeq());
    return index >= start && index < end;
  }, [activePrompt, end, indexOfSeq, start]);
  return useSyncExternalStore(activePrompt.subscribe, read, read);
}
