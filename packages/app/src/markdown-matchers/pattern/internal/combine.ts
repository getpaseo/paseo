import { overlaps } from "./char-set";
import type { PortableAlternative } from "./emit";

interface GuardedGroup {
  guard: string;
  alternatives: PortableAlternative[];
}

/**
 * One source that matches what `alternatives` match, earlier ones first. Alternatives behind the
 * same guard are grouped so the engine checks that guard once per attempt. A lookbehind is the
 * most expensive step on ICU and Boost, and ten ticket-like patterns otherwise repeat the same
 * one ten times at every word start.
 */
export function joinAlternatives(alternatives: readonly PortableAlternative[]): string {
  const groups: GuardedGroup[] = [];
  for (const alternative of alternatives) {
    const group = groupToJoin(groups, alternative);
    if (group) {
      group.alternatives.push(alternative);
    } else {
      groups.push({ guard: alternative.guard, alternatives: [alternative] });
    }
  }
  return groups.map(formatGroup).join("|");
}

/**
 * Joining an earlier group moves the alternative ahead of every group after it. That keeps the
 * order of results only when none of those can match where it does, which holds when their
 * matches begin with different characters.
 */
function groupToJoin(
  groups: readonly GuardedGroup[],
  alternative: PortableAlternative,
): GuardedGroup | null {
  const index = groups.findLastIndex((group) => group.guard === alternative.guard);
  if (index < 0) {
    return null;
  }
  const jumped = groups.slice(index + 1).flatMap((group) => group.alternatives);
  const keepsOrder = jumped.every((other) => !overlaps(other.first, alternative.first));
  return keepsOrder ? groups[index] : null;
}

function formatGroup(group: GuardedGroup): string {
  const bodies = group.alternatives.map((alternative) => alternative.body);
  if (bodies.length === 1 || group.guard === "") {
    return bodies.map((body) => group.guard + body).join("|");
  }
  return `${group.guard}(?:${bodies.join("|")})`;
}
