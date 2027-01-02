export interface AcpSelectChoiceCandidate {
  value: string;
}

export interface AcpSelectGroupCandidate {
  group: string;
  options: readonly AcpSelectChoiceCandidate[];
}

export interface AcpConfigOptionCandidate {
  category?: string | null;
  type: "select" | "boolean";
  options?: readonly (AcpSelectChoiceCandidate | AcpSelectGroupCandidate)[];
}

function choiceValues(option: AcpConfigOptionCandidate): string[] {
  if (option.type !== "select" || !option.options) return [];
  return option.options.flatMap((entry) =>
    "group" in entry ? entry.options.map((choice) => choice.value) : [entry.value],
  );
}

/**
 * Picks the active `thought_level` option across discovery, config readback, and writes. When a
 * model advertises both a boolean toggle and an effort selector, display the effort levels while
 * routing a saved toggle value to the selector that accepts it.
 */
export function selectThoughtLevelOption<Option extends AcpConfigOptionCandidate>(
  options: readonly Option[],
  value?: string,
): Option | undefined {
  const matching = options.filter((option) => option.category === "thought_level");
  if (matching.length <= 1) return matching[0];
  const candidates = value
    ? matching.filter((option) => choiceValues(option).includes(value))
    : matching;
  const levels = candidates.find((option) =>
    choiceValues(option).some((choice) => choice !== "true" && choice !== "false"),
  );
  return levels ?? candidates[0] ?? matching[0];
}
