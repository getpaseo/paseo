import { filePanelExtension, parseFilePanelSelectorKey, type FilePanelCandidate } from "../resolve";

const selectorValueCollator = new Intl.Collator();

/** One selector key in Settings > Files. */
export interface FilePanelSettingsRow<Candidate> {
  selectorKey: string;
  /** Every known panel for the key, coalesced across hosts, in resolver order. */
  candidates: readonly Candidate[];
  /** The remembered panel, which may be on no connected host; null means Paseo asks on open. */
  associatedPanelId: string | null;
}

interface DecoratedRow<Candidate> {
  value: string;
  row: FilePanelSettingsRow<Candidate>;
}

interface CandidateIndex<Candidate> {
  candidates: Candidate[];
  byExtension: Map<string, number[]>;
  byFilename: Map<string, number[]>;
  builtinByExtension: Set<string>;
  builtinByFilename: Set<string>;
  nonBuiltinByExtension: Set<string>;
  nonBuiltinByFilename: Set<string>;
  allIndices: number[];
  allHasNonBuiltin: boolean;
  keys: Set<string>;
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
  const index = buildCandidateIndex(input.candidates, input.associations);
  const extEntries: DecoratedRow<Candidate>[] = [];
  const nameEntries: DecoratedRow<Candidate>[] = [];

  for (const selectorKey of index.keys) {
    const parsed = parseFilePanelSelectorKey(selectorKey);
    const row = buildRowForSelectorKey(
      index,
      selectorKey,
      parsed.kind,
      parsed.value,
      input.associations[selectorKey] ?? null,
    );
    if (row === null) continue;
    const entry: DecoratedRow<Candidate> = { value: parsed.value, row };
    if (parsed.kind === "ext") {
      extEntries.push(entry);
    } else {
      nameEntries.push(entry);
    }
  }

  extEntries.sort(compareDecoratedRows);
  nameEntries.sort(compareDecoratedRows);

  const result: FilePanelSettingsRow<Candidate>[] = [];
  for (let i = 0; i < extEntries.length; i++) {
    result.push(extEntries[i]!.row);
  }
  for (let i = 0; i < nameEntries.length; i++) {
    result.push(nameEntries[i]!.row);
  }
  return result;
}

function buildRowForSelectorKey<Candidate extends FilePanelCandidate>(
  index: CandidateIndex<Candidate>,
  selectorKey: string,
  kind: "ext" | "name",
  value: string,
  associatedPanelId: string | null,
): FilePanelSettingsRow<Candidate> | null {
  const fnKey = kind === "name" ? value : "";
  const extKey = kind === "name" ? filePanelExtension(value) : value;
  const fnMatches = index.byFilename.get(fnKey);
  const extMatches = index.byExtension.get(extKey);
  const hasBuiltinClaimant =
    index.builtinByFilename.has(fnKey) || index.builtinByExtension.has(extKey);
  const includeAll = !hasBuiltinClaimant && index.allIndices.length > 0;

  if (associatedPanelId === null) {
    const hasNonBuiltin =
      index.nonBuiltinByFilename.has(fnKey) ||
      index.nonBuiltinByExtension.has(extKey) ||
      (includeAll && index.allHasNonBuiltin);
    if (!hasNonBuiltin) return null;
    const upperBound =
      (fnMatches?.length ?? 0) +
      (extMatches?.length ?? 0) +
      (includeAll ? index.allIndices.length : 0);
    if (upperBound <= 1) return null;
  }

  const rowCandidates = collectOfferedCandidates(
    index.candidates,
    fnMatches,
    extMatches,
    includeAll ? index.allIndices : undefined,
  );
  if (associatedPanelId === null && rowCandidates.length <= 1) return null;

  return {
    selectorKey,
    candidates: rowCandidates,
    associatedPanelId,
  };
}

function buildCandidateIndex<Candidate extends FilePanelCandidate>(
  inputCandidates: readonly Candidate[],
  associations: Readonly<Record<string, string>>,
): CandidateIndex<Candidate> {
  const seenIds = new Set<string>();
  const candidates: Candidate[] = [];
  const byExtension = new Map<string, number[]>();
  const byFilename = new Map<string, number[]>();
  const builtinByExtension = new Set<string>();
  const builtinByFilename = new Set<string>();
  const nonBuiltinByExtension = new Set<string>();
  const nonBuiltinByFilename = new Set<string>();
  const allIndices: number[] = [];
  let allHasNonBuiltin = false;
  const keys = new Set<string>();

  for (let i = 0; i < inputCandidates.length; i++) {
    const candidate = inputCandidates[i]!;
    if (seenIds.has(candidate.id)) continue;
    seenIds.add(candidate.id);
    const candidateIndex = candidates.length;
    candidates.push(candidate);

    const { files } = candidate;
    if (files === "all") {
      allIndices.push(candidateIndex);
      if (!candidate.builtin) allHasNonBuiltin = true;
      continue;
    }

    const { extensions, filenames } = files;
    const isBuiltin = candidate.builtin;
    for (let j = 0; j < extensions.length; j++) {
      const ext = extensions[j]!.toLowerCase();
      pushUniqueIndex(byExtension, ext, candidateIndex);
      if (isBuiltin) {
        builtinByExtension.add(ext);
      } else {
        nonBuiltinByExtension.add(ext);
      }
      keys.add(`ext:${ext}`);
    }
    if (filenames !== undefined) {
      for (let j = 0; j < filenames.length; j++) {
        const filename = filenames[j]!;
        pushUniqueIndex(byFilename, filename, candidateIndex);
        if (isBuiltin) {
          builtinByFilename.add(filename);
        } else {
          nonBuiltinByFilename.add(filename);
        }
        keys.add(`name:${filename}`);
      }
    }
  }

  const associationKeys = Object.keys(associations);
  for (let i = 0; i < associationKeys.length; i++) {
    keys.add(associationKeys[i]!);
  }

  return {
    candidates,
    byExtension,
    byFilename,
    builtinByExtension,
    builtinByFilename,
    nonBuiltinByExtension,
    nonBuiltinByFilename,
    allIndices,
    allHasNonBuiltin,
    keys,
  };
}

function pushUniqueIndex(map: Map<string, number[]>, key: string, index: number): void {
  const bucket = map.get(key);
  if (bucket === undefined) {
    map.set(key, [index]);
  } else if (bucket[bucket.length - 1] !== index) {
    bucket.push(index);
  }
}

/**
 * The panels offered under a key, by the resolver's matching rule. The built-in floor (Source) is
 * offered only when no built-in panel claims the key. A remembered panel that does not fit the
 * file when it opens is ignored there.
 */
function collectOfferedCandidates<Candidate>(
  candidates: readonly Candidate[],
  fnMatches: readonly number[] | undefined,
  extMatches: readonly number[] | undefined,
  allMatches: readonly number[] | undefined,
): Candidate[] {
  if (fnMatches === undefined) {
    if (extMatches === undefined) {
      return allMatches !== undefined ? mapIndices(candidates, allMatches) : [];
    }
    return allMatches !== undefined
      ? mergeTwoDisjoint(candidates, extMatches, allMatches)
      : mapIndices(candidates, extMatches);
  }
  if (extMatches === undefined) {
    return allMatches !== undefined
      ? mergeTwoDisjoint(candidates, fnMatches, allMatches)
      : mapIndices(candidates, fnMatches);
  }
  return allMatches !== undefined
    ? mergeThree(candidates, fnMatches, extMatches, allMatches)
    : mergeTwoDedup(candidates, fnMatches, extMatches);
}

function mapIndices<Candidate>(
  candidates: readonly Candidate[],
  indices: readonly number[],
): Candidate[] {
  const result: Candidate[] = [];
  for (let i = 0; i < indices.length; i++) {
    result.push(candidates[indices[i]!]!);
  }
  return result;
}

function mergeTwoDisjoint<Candidate>(
  candidates: readonly Candidate[],
  a: readonly number[],
  b: readonly number[],
): Candidate[] {
  const aLen = a.length;
  const bLen = b.length;
  const result: Candidate[] = [];
  let ai = 0;
  let bi = 0;
  while (ai < aLen && bi < bLen) {
    const aIdx = a[ai]!;
    const bIdx = b[bi]!;
    if (aIdx < bIdx) {
      result.push(candidates[aIdx]!);
      ai++;
    } else {
      result.push(candidates[bIdx]!);
      bi++;
    }
  }
  while (ai < aLen) result.push(candidates[a[ai++]!]!);
  while (bi < bLen) result.push(candidates[b[bi++]!]!);
  return result;
}

function mergeTwoDedup<Candidate>(
  candidates: readonly Candidate[],
  a: readonly number[],
  b: readonly number[],
): Candidate[] {
  const aLen = a.length;
  const bLen = b.length;
  const result: Candidate[] = [];
  let ai = 0;
  let bi = 0;
  while (ai < aLen && bi < bLen) {
    const aIdx = a[ai]!;
    const bIdx = b[bi]!;
    if (aIdx < bIdx) {
      result.push(candidates[aIdx]!);
      ai++;
    } else if (bIdx < aIdx) {
      result.push(candidates[bIdx]!);
      bi++;
    } else {
      result.push(candidates[aIdx]!);
      ai++;
      bi++;
    }
  }
  while (ai < aLen) result.push(candidates[a[ai++]!]!);
  while (bi < bLen) result.push(candidates[b[bi++]!]!);
  return result;
}

function mergeThree<Candidate>(
  candidates: readonly Candidate[],
  a: readonly number[],
  b: readonly number[],
  c: readonly number[],
): Candidate[] {
  const aLen = a.length;
  const bLen = b.length;
  const cLen = c.length;
  const result: Candidate[] = [];
  let ai = 0;
  let bi = 0;
  let ci = 0;
  while (ai < aLen || bi < bLen || ci < cLen) {
    const aIdx = ai < aLen ? a[ai]! : Infinity;
    const bIdx = bi < bLen ? b[bi]! : Infinity;
    const cIdx = ci < cLen ? c[ci]! : Infinity;
    const minIdx = Math.min(aIdx, bIdx, cIdx);
    if (aIdx === minIdx) ai++;
    if (bIdx === minIdx) bi++;
    if (cIdx === minIdx) ci++;
    result.push(candidates[minIdx]!);
  }
  return result;
}

/** Extensions before filenames, each alphabetically. */
function compareDecoratedRows<Candidate>(
  left: DecoratedRow<Candidate>,
  right: DecoratedRow<Candidate>,
): number {
  return selectorValueCollator.compare(left.value, right.value);
}
