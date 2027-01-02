import {
  asksForFilePanel,
  claimsFilePanelSelectorKey,
  filePanelClaimedSelectorKeys,
  parseFilePanelSelectorKey,
  type FilePanelCandidate,
} from "../resolve";

/** One selector key in Settings > Files. */
export interface FilePanelSettingsRow<Candidate> {
  selectorKey: string;
  /** Every known panel for the key, coalesced across hosts, in resolver order. */
  candidates: readonly Candidate[];
  /** The remembered panel, which may be on no connected host; null means Paseo asks on open. */
  associatedPanelId: string | null;
}

/**
 * The keys worth configuring: every key where Paseo would ask, and every key that has an
 * association, so a remembered choice can always be changed or forgotten. A panel installed on
 * several hosts is one candidate.
 */
export function buildFilePanelSettingsRows<Candidate extends FilePanelCandidate>(input: {
  candidates: readonly Candidate[];
  associations: Readonly<Record<string, string>>;
}): FilePanelSettingsRow<Candidate>[] {
  const candidates = coalesceById(input.candidates);
  const keys = new Set([
    ...candidates.flatMap((candidate) => filePanelClaimedSelectorKeys(candidate.files)),
    ...Object.keys(input.associations),
  ]);
  return [...keys]
    .sort(compareSelectorKeys)
    .map((selectorKey) => ({
      selectorKey,
      candidates: offeredCandidates(candidates, selectorKey),
      associatedPanelId: input.associations[selectorKey] ?? null,
    }))
    .filter((row) => asksForFilePanel(row.candidates) || row.associatedPanelId !== null);
}

/**
 * The panels offered under a key, by the resolver's matching rule. The built-in floor (Source) is
 * offered only when no built-in panel claims the key. A remembered panel that does not fit the
 * file when it opens is ignored there.
 */
function offeredCandidates<Candidate extends FilePanelCandidate>(
  candidates: readonly Candidate[],
  selectorKey: string,
): Candidate[] {
  const claiming = candidates.filter(
    (candidate) =>
      candidate.files !== "all" && claimsFilePanelSelectorKey(candidate.files, selectorKey),
  );
  return candidates.filter((candidate) =>
    candidate.files === "all"
      ? !claiming.some((claimant) => claimant.builtin)
      : claiming.includes(candidate),
  );
}

function coalesceById<Candidate extends { id: string }>(
  candidates: readonly Candidate[],
): Candidate[] {
  const byId = new Map<string, Candidate>();
  for (const candidate of candidates) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
  }
  return [...byId.values()];
}

/** Extensions before filenames, each alphabetically. */
function compareSelectorKeys(left: string, right: string): number {
  const a = parseFilePanelSelectorKey(left);
  const b = parseFilePanelSelectorKey(right);
  if (a.kind !== b.kind) return a.kind === "ext" ? -1 : 1;
  return a.value.localeCompare(b.value);
}

/** Group only rows with identical choices. Remembered keys without a plugin stay individually resettable. */
export function groupFilePanelSettingsRows<Candidate extends FilePanelCandidate>(
  rows: readonly FilePanelSettingsRow<Candidate>[],
): FilePanelSettingsRow<Candidate>[][] {
  const groups = new Map<string, FilePanelSettingsRow<Candidate>[]>();
  for (const row of rows) {
    // All candidate lists are subsequences of the same ordered catalog.
    const key = asksForFilePanel(row.candidates)
      ? JSON.stringify(row.candidates.map((panel) => panel.id))
      : row.selectorKey;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}
