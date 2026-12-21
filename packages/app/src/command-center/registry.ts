import type {
  CommandCenterContribution,
  CommandCenterContributionPresentation,
  CommandCenterContributionSnapshot,
  CommandCenterRegistration,
  CommandCenterRegistrationOwner,
  CommandCenterSublist,
} from "./contributions";
import { compareText } from "@/utils/collation";

export interface CommandCenterRegistry {
  getSnapshot(): CommandCenterContributionSnapshot;
  subscribe(listener: () => void): () => void;
  replace(registration: CommandCenterRegistration): void;
  remove(owner: CommandCenterRegistrationOwner): void;
}

interface ActiveRegistration {
  owner: CommandCenterRegistrationOwner;
  contributions: readonly CommandCenterContribution[];
  prefixed: readonly CommandCenterContribution[];
}

const EMPTY_SNAPSHOT: CommandCenterContributionSnapshot = { contributions: [] };

function contributionId(sourceId: string, id: string): string {
  return `${sourceId}:${id}`;
}

function compareContributions(
  left: CommandCenterContribution,
  right: CommandCenterContribution,
): number {
  if (left.groupRank !== right.groupRank) return left.groupRank - right.groupRank;
  const groupDelta = compareText(left.group, right.group);
  if (groupDelta !== 0) return groupDelta;
  if (left.rank !== right.rank) return left.rank - right.rank;
  return compareText(left.id, right.id);
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function sameShortcutKeys(
  left: readonly (readonly string[])[] | undefined,
  right: readonly (readonly string[])[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.length === right.length &&
    left.every((chord, index) => sameStringArray(chord, right[index]!))
  );
}

function samePresentation(
  left: CommandCenterContributionPresentation,
  right: CommandCenterContributionPresentation,
): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind || left.icon !== right.icon || left.testId !== right.testId) {
    return false;
  }
  if (left.kind === "action" && right.kind === "action") {
    return (
      left.title === right.title &&
      left.subtitle === right.subtitle &&
      left.value === right.value &&
      left.sectionTitle === right.sectionTitle &&
      sameShortcutKeys(left.shortcutKeys, right.shortcutKeys)
    );
  }
  if (left.kind === "choice" && right.kind === "choice") {
    return left.selected === right.selected && sameStringArray(left.path, right.path);
  }
  return false;
}

function sameSublist(
  left: CommandCenterSublist | undefined,
  right: CommandCenterSublist | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.kind !== right.kind ||
    left.id !== right.id ||
    left.title !== right.title ||
    left.placeholder !== right.placeholder
  ) {
    return false;
  }
  if (left.kind === "items" && right.kind === "items") {
    return sameContributions(left.items, right.items);
  }
  return true;
}

function sameContribution(
  left: CommandCenterContribution,
  right: CommandCenterContribution,
): boolean {
  if (left === right) return true;
  return (
    left.id === right.id &&
    left.group === right.group &&
    left.groupRank === right.groupRank &&
    left.rank === right.rank &&
    left.visibility === right.visibility &&
    left.run === right.run &&
    sameStringArray(left.keywords, right.keywords) &&
    samePresentation(left.presentation, right.presentation) &&
    sameSublist(left.sublist, right.sublist)
  );
}

function sameContributions(
  left: readonly CommandCenterContribution[],
  right: readonly CommandCenterContribution[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => sameContribution(item, right[index]!))
  );
}

export function createCommandCenterRegistry(): CommandCenterRegistry {
  const registrations = new Map<string, ActiveRegistration>();
  const listeners = new Set<() => void>();
  let snapshot = EMPTY_SNAPSHOT;

  function prefixContribution(
    sourceId: string,
    contribution: CommandCenterContribution,
  ): CommandCenterContribution {
    const id = contributionId(sourceId, contribution.id);
    if (contribution.sublist) {
      if (contribution.sublist.kind === "items") {
        return {
          ...contribution,
          id,
          sublist: {
            ...contribution.sublist,
            items: contribution.sublist.items.map((item) => prefixContribution(sourceId, item)),
          },
        };
      }
      return { ...contribution, id };
    }
    return { ...contribution, id };
  }

  function publish(): void {
    const contributions: CommandCenterContribution[] = [];
    const ids = new Set<string>();

    for (const registration of registrations.values()) {
      for (const contribution of registration.prefixed) {
        if (ids.has(contribution.id)) {
          throw new Error(`Duplicate Command Center contribution id: ${contribution.id}`);
        }
        ids.add(contribution.id);
        contributions.push(contribution);
      }
    }
    contributions.sort(compareContributions);

    if (sameContributions(snapshot.contributions, contributions)) return;
    snapshot = contributions.length === 0 ? EMPTY_SNAPSHOT : { contributions };
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    replace(registration) {
      const current = registrations.get(registration.owner.sourceId);
      if (
        current?.owner.token === registration.owner.token &&
        sameContributions(current.contributions, registration.contributions)
      ) {
        return;
      }
      const ids = new Set<string>();
      const prefixed: CommandCenterContribution[] = [];
      for (const contribution of registration.contributions) {
        const id = contributionId(registration.owner.sourceId, contribution.id);
        if (ids.has(id)) throw new Error(`Duplicate Command Center contribution id: ${id}`);
        ids.add(id);
        prefixed.push(prefixContribution(registration.owner.sourceId, contribution));
      }
      registrations.set(registration.owner.sourceId, {
        ...registration,
        prefixed,
      });
      publish();
    },
    remove(owner) {
      const current = registrations.get(owner.sourceId);
      if (current?.owner.token !== owner.token) return;
      registrations.delete(owner.sourceId);
      publish();
    },
  };
}
