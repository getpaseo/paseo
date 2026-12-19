export type FilePanelFileKind = "text" | "image" | "binary";

/** What resolution knows about a file: its path and the kind its stat reports, never contents. */
export interface FilePanelFile {
  path: string;
  kind: FilePanelFileKind;
}

export interface FilePanelSelector {
  extensions: readonly string[];
  filenames?: readonly string[];
}

/** A selector, or `"all"`: every file of the panel's `fileKind`. */
export type FilePanelFiles = FilePanelSelector | "all";

export interface FilePanelCandidate {
  id: string;
  /** Paseo's own panel. Paseo asks which panel opens a file only when a plugin panel claims it. */
  builtin: boolean;
  files: FilePanelFiles;
  /** The only kind of file a built-in panel reads. Plugin panels are offered for any kind. */
  fileKind?: FilePanelFileKind;
}

export interface FilePanelResolution<Candidate> {
  panel: Candidate | null;
  candidates: readonly Candidate[];
  selectorKey: string;
  /** The remembered candidate for `selectorKey`, when this host has it. */
  associatedPanelId: string | null;
}

export function filePanelExtension(path: string): string {
  return extensionOfName(filePanelBasename(path));
}

function extensionOfName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function filePanelBasename(path: string): string {
  const trimmed = path.trim();
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
}

/** Which files an association applies to: one extension, or one exact filename. */
export interface FilePanelSelectorKey {
  kind: "ext" | "name";
  value: string;
}

function filePanelSelectorKey(key: FilePanelSelectorKey): string {
  return `${key.kind}:${key.value}`;
}

export function parseFilePanelSelectorKey(selectorKey: string): FilePanelSelectorKey {
  const separator = selectorKey.indexOf(":");
  const kind = selectorKey.slice(0, separator) === "name" ? "name" : "ext";
  return { kind, value: selectorKey.slice(separator + 1) };
}

function matchesName(name: string, extension: string, selector: FilePanelSelector): boolean {
  if (selector.filenames?.includes(name)) return true;
  return selector.extensions.some((entry) => entry.toLowerCase() === extension);
}

/** The selector keys a panel claims by name: one per extension and one per filename. */
export function filePanelClaimedSelectorKeys(files: FilePanelFiles): string[] {
  if (files === "all") return [];
  const selector = files;
  return [
    ...selector.extensions.map((extension) =>
      filePanelSelectorKey({ kind: "ext", value: extension.toLowerCase() }),
    ),
    ...(selector.filenames ?? []).map((filename) =>
      filePanelSelectorKey({ kind: "name", value: filename }),
    ),
  ];
}

/**
 * Whether a panel is offered for files under `selectorKey`, by the resolver's matching rule. The
 * file kind depends on the file, so it is not part of the answer.
 */
export function claimsFilePanelSelectorKey(
  selector: FilePanelSelector,
  selectorKey: string,
): boolean {
  const { kind, value } = parseFilePanelSelectorKey(selectorKey);
  return kind === "name"
    ? matchesName(value, filePanelExtension(value), selector)
    : matchesName("", value, selector);
}

/**
 * A built-in panel claiming every file of its kind (Source) is the floor: a candidate only for
 * files no other built-in panel claims, never an alternative beside one.
 */
function isBuiltinFloor(candidate: FilePanelCandidate): boolean {
  return candidate.builtin && candidate.files === "all";
}

interface FilePanelIndex {
  length: number;
  first: FilePanelCandidate | undefined;
  mid: FilePanelCandidate | undefined;
  last: FilePanelCandidate | undefined;
  byFilename: Map<string, number[]>;
  byExtension: Map<string, number[]>;
  all: number[];
}

const candidateIndexCache = new WeakMap<readonly FilePanelCandidate[], FilePanelIndex>();

function pushUniqueIndex(map: Map<string, number[]>, key: string, index: number): void {
  const bucket = map.get(key);
  if (bucket === undefined) {
    map.set(key, [index]);
  } else if (bucket[bucket.length - 1] !== index) {
    bucket.push(index);
  }
}

function getFilePanelIndex(candidates: readonly FilePanelCandidate[]): FilePanelIndex {
  const len = candidates.length;
  const cached = candidateIndexCache.get(candidates);
  if (
    cached !== undefined &&
    cached.length === len &&
    (len === 0 ||
      (cached.first === candidates[0] &&
        cached.mid === candidates[len >> 1] &&
        cached.last === candidates[len - 1]))
  ) {
    return cached;
  }

  const byFilename = new Map<string, number[]>();
  const byExtension = new Map<string, number[]>();
  const all: number[] = [];

  for (let index = 0; index < len; index++) {
    const candidate = candidates[index]!;
    const { files } = candidate;
    if (files === "all") {
      all.push(index);
      continue;
    }
    const { extensions, filenames } = files;
    for (let i = 0; i < extensions.length; i++) {
      pushUniqueIndex(byExtension, extensions[i]!.toLowerCase(), index);
    }
    if (filenames !== undefined) {
      for (let i = 0; i < filenames.length; i++) {
        pushUniqueIndex(byFilename, filenames[i]!, index);
      }
    }
  }

  const index: FilePanelIndex = {
    length: len,
    first: len > 0 ? candidates[0] : undefined,
    mid: len > 0 ? candidates[len >> 1] : undefined,
    last: len > 0 ? candidates[len - 1] : undefined,
    byFilename,
    byExtension,
    all,
  };
  candidateIndexCache.set(candidates, index);
  return index;
}

/** Paseo asks which panel opens a file only when a plugin panel is one of several candidates. */
export function asksForFilePanel(candidates: readonly FilePanelCandidate[]): boolean {
  return candidates.length > 1 && candidates.some((candidate) => !candidate.builtin);
}

function matchesFileKind(candidate: FilePanelCandidate, kind: FilePanelFileKind): boolean {
  return candidate.fileKind === undefined || candidate.fileKind === kind;
}

function collectExtensionMatches<Candidate extends FilePanelCandidate>(
  allCandidates: readonly Candidate[],
  kind: FilePanelFileKind,
  extMatches: readonly number[] | undefined,
): Candidate[] {
  const matching: Candidate[] = [];
  if (extMatches === undefined) return matching;
  for (let i = 0; i < extMatches.length; i++) {
    const candidate = allCandidates[extMatches[i]!]!;
    if (matchesFileKind(candidate, kind)) matching.push(candidate);
  }
  return matching;
}

function indexAt(indices: readonly number[] | undefined, pos: number): number {
  return indices !== undefined && pos < indices.length ? indices[pos]! : Infinity;
}

function collectMatchingCandidates<Candidate extends FilePanelCandidate>(
  allCandidates: readonly Candidate[],
  kind: FilePanelFileKind,
  all: readonly number[],
  fnMatches: readonly number[] | undefined,
  extMatches: readonly number[] | undefined,
): { candidates: Candidate[]; matchedFilename: boolean } {
  const matching: Candidate[] = [];
  let claimedByBuiltin = false;
  let hasBuiltinFloor = false;
  let matchedFilename = false;
  let ai = 0;
  let fi = 0;
  let ei = 0;

  while (true) {
    const aIdx = indexAt(all, ai);
    const fIdx = indexAt(fnMatches, fi);
    const eIdx = indexAt(extMatches, ei);
    const minIdx = Math.min(aIdx, fIdx, eIdx);
    if (minIdx === Infinity) break;

    const fromFilename = fIdx === minIdx;
    if (aIdx === minIdx) ai++;
    if (fromFilename) fi++;
    if (eIdx === minIdx) ei++;

    const candidate = allCandidates[minIdx]!;
    if (!matchesFileKind(candidate, kind)) continue;
    matching.push(candidate);
    if (candidate.builtin) {
      hasBuiltinFloor ||= candidate.files === "all";
      claimedByBuiltin ||= candidate.files !== "all";
    }
    matchedFilename ||= fromFilename;
  }

  const candidates =
    claimedByBuiltin && hasBuiltinFloor
      ? matching.filter((candidate) => !isBuiltinFloor(candidate))
      : matching;
  return { candidates, matchedFilename };
}

export function resolveFilePanel<Candidate extends FilePanelCandidate>(input: {
  file: FilePanelFile;
  candidates: readonly Candidate[];
  associations: Readonly<Record<string, string>>;
  /** A panel chosen for this tab open; wins over the association while it is a candidate. */
  choice?: string | null;
}): FilePanelResolution<Candidate> {
  const { file, associations } = input;
  const filename = filePanelBasename(file.path);
  const extension = extensionOfName(filename);
  const index = getFilePanelIndex(input.candidates);
  const fnMatches = index.byFilename.get(filename);
  const extMatches = index.byExtension.get(extension);
  const { candidates, matchedFilename } =
    index.all.length === 0 && fnMatches === undefined
      ? {
          candidates: collectExtensionMatches(input.candidates, file.kind, extMatches),
          matchedFilename: false,
        }
      : collectMatchingCandidates(input.candidates, file.kind, index.all, fnMatches, extMatches);
  const selectorKey = matchedFilename
    ? filePanelSelectorKey({ kind: "name", value: filename })
    : filePanelSelectorKey({ kind: "ext", value: extension });
  const associatedId = associations[selectorKey];
  const associated =
    associatedId !== undefined
      ? candidates.find((candidate) => candidate.id === associatedId)
      : undefined;
  const choice = input.choice;
  const chosen =
    choice !== undefined && choice !== null
      ? candidates.find((candidate) => candidate.id === choice)
      : undefined;
  const panel = chosen ?? associated ?? candidates[0] ?? null;
  return { panel, candidates, selectorKey, associatedPanelId: associated?.id ?? null };
}
