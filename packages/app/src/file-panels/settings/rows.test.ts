import { describe, expect, it } from "vitest";
import { filePanelCatalog, sourceFilePanel } from "../catalog";
import {
  asksForFilePanel,
  claimsFilePanelSelectorKey,
  filePanelClaimedSelectorKeys,
  parseFilePanelSelectorKey,
  type FilePanelCandidate,
} from "../resolve";
import { buildFilePanelSettingsRows, type FilePanelSettingsRow } from "./rows";

/** Exact pre-optimization baseline for equivalence verification. */
function baselineBuildFilePanelSettingsRows<Candidate extends FilePanelCandidate>(input: {
  candidates: readonly Candidate[];
  associations: Readonly<Record<string, string>>;
}): FilePanelSettingsRow<Candidate>[] {
  const byId = new Map<string, Candidate>();
  for (const candidate of input.candidates) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
  }
  const candidates = [...byId.values()];
  const keys = new Set([
    ...candidates.flatMap((candidate) => filePanelClaimedSelectorKeys(candidate.files)),
    ...Object.keys(input.associations),
  ]);
  return [...keys]
    .sort((left, right) => {
      const a = parseFilePanelSelectorKey(left);
      const b = parseFilePanelSelectorKey(right);
      if (a.kind !== b.kind) return a.kind === "ext" ? -1 : 1;
      return a.value.localeCompare(b.value);
    })
    .map((selectorKey) => {
      const claiming = candidates.filter(
        (candidate) =>
          candidate.files !== "all" && claimsFilePanelSelectorKey(candidate.files, selectorKey),
      );
      const offered = candidates.filter((candidate) =>
        candidate.files === "all"
          ? !claiming.some((claimant) => claimant.builtin)
          : claiming.includes(candidate),
      );
      return {
        selectorKey,
        candidates: offered,
        associatedPanelId: input.associations[selectorKey] ?? null,
      };
    })
    .filter((row) => asksForFilePanel(row.candidates) || row.associatedPanelId !== null);
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type HostedCandidate = FilePanelCandidate & { serverId?: string };

const builtinMarkdown: HostedCandidate = filePanelCatalog([])[0];
const builtinImage: HostedCandidate = filePanelCatalog([])[2];
const source: HostedCandidate = sourceFilePanel;

/** What Settings reads: the built-ins and every host's plugin panels, in catalog order. */
function catalog(...plugins: HostedCandidate[]): HostedCandidate[] {
  return [...filePanelCatalog(plugins)];
}

function richMarkdown(serverId: string): HostedCandidate {
  return {
    id: "plugin:markdown-panel/rich-markdown",
    builtin: false,
    files: { extensions: ["MD"] },
    serverId,
  };
}

const dockerfile: HostedCandidate = {
  id: "plugin:docker/dockerfile",
  builtin: false,
  files: { extensions: [], filenames: ["Dockerfile"] },
  serverId: "host-a",
};

function rows(candidates: HostedCandidate[], associations: Record<string, string> = {}) {
  return buildFilePanelSettingsRows({ candidates, associations });
}

describe("buildFilePanelSettingsRows", () => {
  it("has nothing to configure when only built-in panels claim a key", () => {
    expect(rows(catalog())).toEqual([]);
  });

  it("lists a key a plugin panel claims with the built-in first and no Source", () => {
    const plugin = richMarkdown("host-a");
    expect(rows(catalog(plugin))).toEqual([
      {
        selectorKey: "ext:md",
        candidates: [builtinMarkdown, plugin],
        associatedPanelId: null,
      },
    ]);
  });

  it("offers Source on a key only a plugin panel claims, as the picker does for a text file", () => {
    const toml: HostedCandidate = {
      id: "plugin:toml/toml",
      builtin: false,
      files: { extensions: ["toml"] },
    };
    expect(rows(catalog(toml))).toEqual([
      { selectorKey: "ext:toml", candidates: [toml, source], associatedPanelId: null },
    ]);
    const other: HostedCandidate = { ...dockerfile, id: "plugin:other/dockerfile" };
    expect(rows(catalog(dockerfile, other))[0]?.candidates).toEqual([dockerfile, other, source]);
  });

  it("does not offer Source on a key the built-in image panel claims", () => {
    const viewer: HostedCandidate = {
      id: "plugin:viewer/png",
      builtin: false,
      files: { extensions: ["png"] },
    };
    expect(rows(catalog(viewer))).toEqual([
      { selectorKey: "ext:png", candidates: [builtinImage, viewer], associatedPanelId: null },
    ]);
  });

  it("offers a panel installed on several hosts once, as the first host has it", () => {
    const first = richMarkdown("host-a");
    const [row] = rows(catalog(first, richMarkdown("host-b")));
    expect(row?.candidates).toEqual([builtinMarkdown, first]);
  });

  it("keeps a remembered key that only built-in panels claim", () => {
    expect(rows(catalog(), { "ext:markdown": source.id })).toEqual([
      {
        selectorKey: "ext:markdown",
        candidates: [builtinMarkdown],
        associatedPanelId: source.id,
      },
    ]);
  });

  it("offers only Source on a text key no other panel claims", () => {
    expect(rows(catalog(), { "ext:ts": source.id })).toEqual([
      { selectorKey: "ext:ts", candidates: [source], associatedPanelId: source.id },
    ]);
  });

  it("keeps a remembered key whose panel is on no connected host", () => {
    expect(rows(catalog(), { "ext:pdf": "plugin:pdf-panel/pdf" })).toEqual([
      { selectorKey: "ext:pdf", candidates: [source], associatedPanelId: "plugin:pdf-panel/pdf" },
    ]);
  });

  it("offers extension panels on a filename key the way the resolver does", () => {
    const named: HostedCandidate = {
      ...dockerfile,
      id: "plugin:readme/readme",
      files: { extensions: [], filenames: ["README.md"] },
    };
    const keys = rows(catalog(named)).map((row) => row.selectorKey);
    expect(keys).toEqual(["name:README.md"]);
    expect(rows(catalog(named))[0]?.candidates).toEqual([builtinMarkdown, named]);
  });

  it("orders extensions before filenames, each alphabetically", () => {
    const other: HostedCandidate = { ...dockerfile, id: "plugin:other/dockerfile" };
    const html: HostedCandidate = {
      ...richMarkdown("host-a"),
      id: "plugin:web/html",
      files: { extensions: ["html"] },
    };
    const keys = rows(catalog(dockerfile, other, html, richMarkdown("host-a"))).map(
      (row) => row.selectorKey,
    );
    expect(keys).toEqual(["ext:html", "ext:md", "name:Dockerfile"]);
  });

  it("handles empty inputs and remembered keys without any candidates", () => {
    expect(rows([])).toEqual([]);
    expect(rows([], { "ext:ts": "plugin:ts/view", "name:Makefile": "plugin:make/view" })).toEqual([
      { selectorKey: "ext:ts", candidates: [], associatedPanelId: "plugin:ts/view" },
      { selectorKey: "name:Makefile", candidates: [], associatedPanelId: "plugin:make/view" },
    ]);
  });

  it("deduplicates a candidate matching both extension and filename without false positives", () => {
    const dual: HostedCandidate = {
      id: "plugin:dual/readme",
      builtin: false,
      files: { extensions: ["MD", "md"], filenames: ["README.md", "README.md"] },
    };
    // Without any "all" candidate, only 1 candidate matches both ext:md and name:README.md.
    expect(rows([dual])).toEqual([]);
    // With an association, the candidate appears only once.
    expect(rows([dual], { "name:README.md": dual.id })).toEqual([
      { selectorKey: "name:README.md", candidates: [dual], associatedPanelId: dual.id },
    ]);
    // With Source present, dual appears once before Source.
    expect(rows([dual, source])).toEqual([
      { selectorKey: "ext:md", candidates: [dual, source], associatedPanelId: null },
      { selectorKey: "name:README.md", candidates: [dual, source], associatedPanelId: null },
    ]);
  });

  it("preserves resolver order with multiple all-file candidates at arbitrary positions", () => {
    const pluginAllFirst: HostedCandidate = {
      id: "plugin:all/first",
      builtin: false,
      files: "all",
    };
    const pluginToml: HostedCandidate = {
      id: "plugin:toml/view",
      builtin: false,
      files: { extensions: ["toml"] },
    };
    const builtinAllLast: HostedCandidate = {
      id: "builtin:source",
      builtin: true,
      files: "all",
    };
    const builtinMd: HostedCandidate = {
      id: "builtin:md",
      builtin: true,
      files: { extensions: ["md"] },
    };
    const pluginMd: HostedCandidate = {
      id: "plugin:md/view",
      builtin: false,
      files: { extensions: ["md"] },
    };
    const candidates = [pluginAllFirst, pluginToml, builtinMd, pluginMd, builtinAllLast];
    const associations = { "ext:unknown": pluginAllFirst.id };
    expect(rows(candidates, associations)).toEqual(
      baselineBuildFilePanelSettingsRows({ candidates, associations }),
    );
  });

  it("matches baseline for empty-string extensions/filenames, duplicate IDs, and unusual association keys", () => {
    const candidates: HostedCandidate[] = [
      { id: "builtin:empty-ext", builtin: true, files: { extensions: [""] } },
      { id: "plugin:empty-fn", builtin: false, files: { extensions: [], filenames: [""] } },
      {
        id: "plugin:dup",
        builtin: false,
        files: { extensions: ["rs"], filenames: ["Cargo.toml"] },
        serverId: "host-1",
      },
      // Duplicate ID with different files must be ignored completely.
      {
        id: "plugin:dup",
        builtin: true,
        files: { extensions: ["zig"], filenames: ["build.zig"] },
        serverId: "host-2",
      },
      source,
    ];
    const associations = {
      "ext:MD": "plugin:upper",
      "foo:rs": "plugin:unusual-prefix",
      rs: "plugin:no-colon",
      "": "plugin:empty-key",
      "name:  path/to/Cargo.toml  ": "plugin:spaced",
      "name:Dockerfile": "plugin:docker",
    };
    expect(rows(candidates, associations)).toEqual(
      baselineBuildFilePanelSettingsRows({ candidates, associations }),
    );
  });

  it("matches baseline output identically across randomized catalogs and associations", () => {
    const extensionPool = ["md", "MD", "ts", "tsx", "json", "toml", "png", "svg", "yaml", "rs", ""];
    const filenamePool = [
      "Dockerfile",
      "Makefile",
      "README.md",
      "package.json",
      "Cargo.toml",
      "logo.png",
      "notes.txt",
      "dir/sub/README.md",
      "",
    ];

    for (let seed = 1; seed <= 30; seed++) {
      const rand = createMulberry32(seed * 7919);
      const candidateCount = 1 + Math.floor(rand() * 40);
      const candidates: HostedCandidate[] = [];

      for (let i = 0; i < candidateCount; i++) {
        const duplicate = i > 0 && rand() < 0.2;
        const id = duplicate
          ? candidates[Math.floor(rand() * candidates.length)]!.id
          : `panel-${i}`;
        const builtin = rand() < 0.3;
        const isAll = rand() < 0.12;
        if (isAll) {
          candidates.push({ id, builtin, files: "all", serverId: `host-${i % 3}` });
          continue;
        }
        const extCount = Math.floor(rand() * 4);
        const extensions: string[] = [];
        for (let e = 0; e < extCount; e++) {
          extensions.push(extensionPool[Math.floor(rand() * extensionPool.length)]!);
        }
        const hasFilenames = rand() < 0.6;
        const filenames: string[] | undefined = hasFilenames ? [] : undefined;
        if (filenames) {
          const fnCount = Math.floor(rand() * 3);
          for (let f = 0; f < fnCount; f++) {
            filenames.push(filenamePool[Math.floor(rand() * filenamePool.length)]!);
          }
        }
        candidates.push({
          id,
          builtin,
          files: filenames ? { extensions, filenames } : { extensions },
          serverId: `host-${i % 3}`,
        });
      }

      const associations: Record<string, string> = {};
      const assocCount = Math.floor(rand() * 20);
      for (let a = 0; a < assocCount; a++) {
        const kindRoll = rand();
        let key: string;
        if (kindRoll < 0.45) {
          key = `ext:${extensionPool[Math.floor(rand() * extensionPool.length)]!}`;
        } else if (kindRoll < 0.85) {
          key = `name:${filenamePool[Math.floor(rand() * filenamePool.length)]!}`;
        } else if (kindRoll < 0.93) {
          key = `other:${extensionPool[Math.floor(rand() * extensionPool.length)]!}`;
        } else {
          key = extensionPool[Math.floor(rand() * extensionPool.length)]!;
        }
        associations[key] = `panel-${Math.floor(rand() * (candidateCount + 5))}`;
      }

      const expected = baselineBuildFilePanelSettingsRows({ candidates, associations });
      const actual = buildFilePanelSettingsRows({ candidates, associations });
      expect(actual, `seed=${seed}`).toEqual(expected);
    }
  });
});
