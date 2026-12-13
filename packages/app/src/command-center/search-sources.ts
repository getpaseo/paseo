import { REMOTE_SECTION_BAND, type CommandCenterResultSection } from "./results";

export type CommandCenterSearchSourceBand = "near" | "far";

export interface CommandCenterSearchSource {
  id: string;
  band: CommandCenterSearchSourceBand;
  /** Deterministic order within the band, strictly after local Workspaces. */
  order: number;
  pending: boolean;
  /** Calm user-facing footer copy shown at the far end while this source is pending. */
  pendingLabel?: string;
  error: string | null;
  sections: readonly CommandCenterResultSection[];
}

export interface RemoteSearchStatus {
  pending: boolean;
  pendingLabel: string | null;
  error: string | null;
}

/**
 * Normalizes far-band remote search sources so none can insert into band 0 (above local
 * Workspaces) or reorder against local sections, keeping deterministic `order`.
 */
export function buildFarSearchSourceSections(
  sources: readonly CommandCenterSearchSource[],
): CommandCenterResultSection[] {
  return [...sources]
    .filter((source) => source.band === "far")
    .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
    .flatMap((source, sourceIndex) =>
      source.sections.map((section, sectionIndex) => ({
        ...section,
        band: REMOTE_SECTION_BAND,
        rank: sourceIndex * 1000 + sectionIndex,
        score: undefined,
      })),
    );
}

/**
 * Aggregates pending state, far-end footer copy, and errors across remote search sources so
 * the input spinner, empty-state guard, and footer share one source of truth.
 */
export function aggregateSearchSourcesStatus(
  sources: readonly CommandCenterSearchSource[],
): RemoteSearchStatus {
  let pending = false;
  let pendingLabel: string | null = null;
  let error: string | null = null;
  const ordered = [...sources].sort(
    (left, right) => left.order - right.order || left.id.localeCompare(right.id),
  );
  for (const source of ordered) {
    if (source.pending) {
      pending = true;
      if (!pendingLabel && source.pendingLabel) {
        pendingLabel = source.pendingLabel;
      }
    }
    if (!error && source.error) {
      error = source.error;
    }
  }
  return { pending, pendingLabel, error };
}
