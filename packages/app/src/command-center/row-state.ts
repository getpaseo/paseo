import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
import type { MatchRange } from "@getpaseo/protocol/search/text-match";
import { findHighlightRanges } from "@/components/ui/highlighted-text-segments";
import { createCommandCenterInteraction, type CommandCenterInteraction } from "./interaction";

/**
 * What a result row reads from the interaction: whether it is the active row, whether the
 * pointer may hover it, and which of its characters the query marks.
 *
 * Rows read these themselves, each for its own answer, instead of taking them as props from the
 * list. A keystroke or a move of the active row then wakes only the rows whose answer changed:
 * the list's render function never changes with them, so the list does not re-render every row.
 */
const RowStateContext = createContext<CommandCenterInteraction>(
  // Outside the command center a row is idle: nothing typed, nothing active.
  createCommandCenterInteraction(() => {}),
);

export const CommandCenterRowStateProvider = RowStateContext.Provider;

export function useIsActiveCommandCenterRow(resultId: string): boolean {
  const interaction = useContext(RowStateContext);
  const isActive = useCallback(
    () => interaction.getSnapshot().activeId === resultId,
    [interaction, resultId],
  );
  return useSyncExternalStore(interaction.subscribe, isActive, isActive);
}

export function useCommandCenterPointerHover(): boolean {
  const interaction = useContext(RowStateContext);
  const enabled = useCallback(() => interaction.getSnapshot().pointerHoverEnabled, [interaction]);
  return useSyncExternalStore(interaction.subscribe, enabled, enabled);
}

/**
 * The characters of `text` the query marks. A keystroke that leaves them the same does not
 * re-render the text.
 */
export function useQueryHighlightRanges(
  text: string,
  options?: { typoTolerant?: boolean },
): readonly MatchRange[] {
  const interaction = useContext(RowStateContext);
  const typoTolerant = options?.typoTolerant ?? false;
  const selectRanges = useCallback(
    (snapshot: ReturnType<CommandCenterInteraction["getSnapshot"]>) =>
      findHighlightRanges(
        snapshot.projectedQuery,
        text,
        typoTolerant ? { typoTolerant: true } : undefined,
      ),
    [text, typoTolerant],
  );
  return useSyncExternalStoreWithSelector(
    interaction.subscribe,
    interaction.getSnapshot,
    interaction.getSnapshot,
    selectRanges,
    sameRanges,
  );
}

function sameRanges(left: readonly MatchRange[], right: readonly MatchRange[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every(
    (range, index) => range.start === right[index].start && range.length === right[index].length,
  );
}
