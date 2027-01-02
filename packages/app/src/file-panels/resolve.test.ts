import { describe, expect, it } from "vitest";
import { resolveFilePanel, type FilePanelCandidate, type FilePanelFile } from "./resolve";

const markdown: FilePanelCandidate = {
  id: "builtin:markdown",
  builtin: true,
  files: { extensions: ["md", "markdown"] },
  fileKind: "text",
};
const alternative: FilePanelCandidate = {
  id: "plugin:notes/markdown",
  builtin: false,
  files: { extensions: ["md", "markdown"] },
};
const file: FilePanelFile = { path: "/docs/README.MD", kind: "text" };

function resolve(
  overrides: Partial<Parameters<typeof resolveFilePanel<FilePanelCandidate>>[0]> = {},
) {
  return resolveFilePanel({
    file,
    candidates: [markdown, alternative],
    associations: {},
    ...overrides,
  });
}

describe("resolveFilePanel", () => {
  it("uses the associated candidate before catalog order", () => {
    expect(resolve({ associations: { "ext:md": alternative.id } })).toEqual({
      panel: alternative,
      candidates: [markdown, alternative],
      selectorKey: "ext:md",
      associatedPanelId: alternative.id,
    });
  });
  it("ignores an absent association without deleting it", () => {
    const associations = { "ext:md": "plugin:absent/markdown" };
    expect(resolve({ associations }).panel).toBe(markdown);
    expect(associations).toEqual({ "ext:md": "plugin:absent/markdown" });
  });
  it("uses a single candidate and preserves catalog order for multiple candidates", () => {
    expect(resolve({ candidates: [alternative] }).panel).toBe(alternative);
    expect(resolve().panel).toBe(markdown);
    expect(resolve({ candidates: [alternative, markdown] }).panel).toBe(alternative);
  });
  it("uses a tab choice before the association and ignores a choice that is not a candidate", () => {
    const associations = { "ext:md": alternative.id };
    expect(resolve({ associations, choice: markdown.id })).toMatchObject({
      panel: markdown,
      associatedPanelId: alternative.id,
    });
    expect(resolve({ associations, choice: "plugin:absent/markdown" }).panel).toBe(alternative);
  });
  it("returns the floor when no selector matches", () => {
    expect(resolve({ file: { ...file, path: "index.ts" } })).toEqual({
      panel: null,
      candidates: [],
      selectorKey: "ext:ts",
      associatedPanelId: null,
    });
  });
  it("offers a panel claiming every file of its kind for files of that kind", () => {
    const every: FilePanelCandidate = { ...markdown, id: "builtin:source", files: "all" };
    expect(resolve({ file: { ...file, path: "index.ts" }, candidates: [every] })).toEqual({
      panel: every,
      candidates: [every],
      selectorKey: "ext:ts",
      associatedPanelId: null,
    });
    expect(resolve({ file: { ...file, kind: "binary" }, candidates: [every] }).panel).toBeNull();
  });
  it("offers a built-in panel claiming every file only when no other built-in claims the file", () => {
    const every: FilePanelCandidate = { ...markdown, id: "builtin:source", files: "all" };
    expect(resolve({ candidates: [markdown, alternative, every] }).candidates).toEqual([
      markdown,
      alternative,
    ]);
    expect(resolve({ candidates: [alternative, every] }).candidates).toEqual([alternative, every]);
    expect(
      resolve({ file: { ...file, kind: "binary" }, candidates: [markdown, every] }).candidates,
    ).toEqual([]);
  });
  it("passes over a built-in panel for another kind of file, even with an association", () => {
    expect(
      resolve({ file: { ...file, kind: "binary" }, associations: { "ext:md": markdown.id } }).panel,
    ).toBe(alternative);
  });
  it("offers plugin panels for every kind of file their selector matches", () => {
    for (const kind of ["text", "image", "binary"] as const) {
      expect(resolve({ file: { ...file, kind }, candidates: [alternative] }).panel).toBe(
        alternative,
      );
    }
  });
  it("uses exact basename keys when an eligible candidate matches by filename", () => {
    const named = { ...alternative, files: { extensions: [], filenames: ["README.MD"] } };
    expect(
      resolve({ candidates: [markdown, named], associations: { "name:README.MD": named.id } }),
    ).toEqual({
      panel: named,
      candidates: [markdown, named],
      selectorKey: "name:README.MD",
      associatedPanelId: named.id,
    });
    expect(resolve({ file: { ...file, path: "README.md" }, candidates: [named] }).panel).toBeNull();
  });
  it("uses extension keys when filename candidates were filtered out", () => {
    const named = {
      ...markdown,
      id: "builtin:named",
      files: { extensions: [], filenames: ["README.MD"] },
    };
    expect(
      resolve({ file: { ...file, kind: "binary" }, candidates: [named, alternative] }).selectorKey,
    ).toBe("ext:md");
  });
  it.each(["/src/Dockerfile", "C:\\src\\Dockerfile"])(
    "matches an extensionless exact filename: %s",
    (path) => {
      const named = { ...alternative, files: { extensions: [], filenames: ["Dockerfile"] } };
      expect(resolve({ file: { ...file, path }, candidates: [named] })).toEqual({
        panel: named,
        candidates: [named],
        selectorKey: "name:Dockerfile",
        associatedPanelId: null,
      });
    },
  );
  it("normalizes extension selectors and keeps extensionless files distinct", () => {
    const upper = { ...alternative, files: { extensions: ["MD"] } };
    expect(resolve({ candidates: [upper] }).panel).toBe(upper);
    expect(resolve({ file: { ...file, path: "README" } }).selectorKey).toBe("ext:");
  });
});

it("opens a binary PDF with its plugin by its selector alone", () => {
  const pdf: FilePanelCandidate = {
    id: "plugin:pdf/viewer",
    builtin: false,
    files: { extensions: ["pdf"] },
  };
  const pdfFile: FilePanelFile = { path: "/workspace/document.pdf", kind: "binary" };
  expect(
    resolveFilePanel({ file: pdfFile, candidates: [markdown, pdf], associations: {} }).panel,
  ).toBe(pdf);
});

describe("resolveFilePanel indexed matching and equivalence", () => {
  function baselineResolveFilePanel<Candidate extends FilePanelCandidate>(input: {
    file: FilePanelFile;
    candidates: readonly Candidate[];
    associations: Readonly<Record<string, string>>;
    choice?: string | null;
  }) {
    const { file: targetFile, associations } = input;
    const trimmed = targetFile.path.trim();
    const filename = trimmed.slice(
      Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1,
    );
    const dot = filename.lastIndexOf(".");
    const extension = dot < 0 ? "" : filename.slice(dot + 1).toLowerCase();
    const matching = input.candidates.filter(
      (candidate) =>
        (candidate.fileKind === undefined || candidate.fileKind === targetFile.kind) &&
        (candidate.files === "all" ||
          Boolean(candidate.files.filenames?.includes(filename)) ||
          candidate.files.extensions.some((entry) => entry.toLowerCase() === extension)),
    );
    const claimedByBuiltin = matching.some(
      (candidate) => candidate.builtin && candidate.files !== "all",
    );
    const candidates = claimedByBuiltin
      ? matching.filter((candidate) => !(candidate.builtin && candidate.files === "all"))
      : matching;
    const matchedFilename = candidates.some(
      (candidate) =>
        candidate.files !== "all" && Boolean(candidate.files.filenames?.includes(filename)),
    );
    const selectorKey = matchedFilename ? `name:${filename}` : `ext:${extension}`;
    const associated = candidates.find((candidate) => candidate.id === associations[selectorKey]);
    const chosen = candidates.find((candidate) => candidate.id === input.choice);
    const panel = chosen ?? associated ?? candidates[0] ?? null;
    return { panel, candidates, selectorKey, associatedPanelId: associated?.id ?? null };
  }

  it("deduplicates a candidate matching both filename and extension and preserves catalog order", () => {
    const floor: FilePanelCandidate = {
      id: "builtin:source",
      builtin: true,
      files: "all",
      fileKind: "text",
    };
    const pluginAll: FilePanelCandidate = {
      id: "plugin:all",
      builtin: false,
      files: "all",
    };
    const dual: FilePanelCandidate = {
      id: "plugin:dual",
      builtin: false,
      files: {
        extensions: ["md", "MD", "md"],
        filenames: ["README.MD", "README.MD"],
      },
    };
    const extOnly: FilePanelCandidate = {
      id: "plugin:ext",
      builtin: false,
      files: { extensions: ["MD"] },
    };
    const candidates = [pluginAll, dual, extOnly, floor];

    const result = resolveFilePanel({
      file: { path: "/repo/README.MD", kind: "text" },
      candidates,
      associations: { "name:README.MD": extOnly.id },
    });

    expect(result).toEqual({
      panel: extOnly,
      candidates: [pluginAll, dual, extOnly, floor],
      selectorKey: "name:README.MD",
      associatedPanelId: extOnly.id,
    });
  });

  it("excludes built-in floor when a built-in claims by filename while keeping plugin all-panels", () => {
    const floor: FilePanelCandidate = {
      id: "builtin:source",
      builtin: true,
      files: "all",
      fileKind: "text",
    };
    const builtinNamed: FilePanelCandidate = {
      id: "builtin:dockerfile",
      builtin: true,
      files: { extensions: [], filenames: ["Dockerfile"] },
      fileKind: "text",
    };
    const pluginAll: FilePanelCandidate = {
      id: "plugin:any",
      builtin: false,
      files: "all",
    };
    const candidates = [floor, pluginAll, builtinNamed];

    expect(
      resolveFilePanel({
        file: { path: "/app/Dockerfile", kind: "text" },
        candidates,
        associations: {},
      }),
    ).toEqual({
      panel: pluginAll,
      candidates: [pluginAll, builtinNamed],
      selectorKey: "name:Dockerfile",
      associatedPanelId: null,
    });
  });

  it("returns consistent results across warm cached lookups and fresh candidate arrays", () => {
    const shared = [
      markdown,
      alternative,
      {
        id: "plugin:json",
        builtin: false,
        files: { extensions: ["JSON", "jsonc"] },
      } satisfies FilePanelCandidate,
    ];

    const first = resolveFilePanel({
      file: { path: "/a/config.json", kind: "text" },
      candidates: shared,
      associations: {},
    });
    const second = resolveFilePanel({
      file: { path: "/a/config.json", kind: "text" },
      candidates: shared,
      associations: { "ext:json": "plugin:json" },
    });
    expect(first.panel?.id).toBe("plugin:json");
    expect(second.panel?.id).toBe("plugin:json");
    expect(second.associatedPanelId).toBe("plugin:json");

    // Fresh array with different order and panels
    const fresh = [alternative, markdown];
    const third = resolveFilePanel({
      file: { path: "/a/README.md", kind: "text" },
      candidates: fresh,
      associations: {},
    });
    expect(third.panel).toBe(alternative);
    expect(third.candidates).toEqual([alternative, markdown]);

    // In-place mutation of a cached array invalidates the cached index
    const mutable: FilePanelCandidate[] = [markdown];
    expect(
      resolveFilePanel({
        file: { path: "/a/README.md", kind: "text" },
        candidates: mutable,
        associations: {},
      }).candidates,
    ).toEqual([markdown]);
    mutable.splice(1, 0, alternative);
    expect(
      resolveFilePanel({
        file: { path: "/a/README.md", kind: "text" },
        candidates: mutable,
        associations: {},
      }).candidates,
    ).toEqual([markdown, alternative]);
  });

  it("matches baseline resolveFilePanel across a full matrix of catalogs, files, kinds, associations, and choices", () => {
    const dupCandidate: FilePanelCandidate = {
      id: "plugin:dup",
      builtin: false,
      files: { extensions: ["md", "MD"], filenames: ["README.MD"] },
    };
    const catalog: readonly FilePanelCandidate[] = [
      { id: "builtin:floor-first", builtin: true, files: "all", fileKind: "text" },
      { id: "plugin:all-any", builtin: false, files: "all" },
      {
        id: "builtin:md",
        builtin: true,
        files: { extensions: ["md", "MARKDOWN"] },
        fileKind: "text",
      },
      dupCandidate,
      {
        id: "builtin:named-text",
        builtin: true,
        files: { extensions: [], filenames: ["README.MD", "Makefile"] },
        fileKind: "text",
      },
      {
        id: "builtin:img",
        builtin: true,
        files: { extensions: ["png", "JPG"] },
        fileKind: "image",
      },
      {
        id: "plugin:pdf",
        builtin: false,
        files: { extensions: ["pdf", "PDF"] },
      },
      {
        id: "plugin:empty-ext",
        builtin: false,
        files: { extensions: [""] },
      },
      {
        id: "plugin:empty-selector",
        builtin: false,
        files: { extensions: [] },
      },
      {
        id: "plugin:dockerfile",
        builtin: false,
        files: { extensions: ["dockerfile"], filenames: ["Dockerfile", "Dockerfile"] },
      },
      dupCandidate,
      { id: "builtin:floor-last", builtin: true, files: "all", fileKind: "text" },
      { id: "builtin:image-floor", builtin: true, files: "all", fileKind: "image" },
    ];

    const paths = [
      "/docs/README.MD",
      "/docs/readme.md",
      "C:\\src\\Dockerfile",
      "  /repo/Makefile  ",
      "/repo/no-extension",
      "/repo/doc.PDF",
      "/repo/photo.PNG",
      "/repo/unknown.xyz",
      "/repo/",
      "",
    ];
    const kinds: readonly FilePanelFile["kind"][] = ["text", "image", "binary"];
    const associationSets: readonly Readonly<Record<string, string>>[] = [
      {},
      { "ext:md": "plugin:dup", "name:README.MD": "builtin:named-text", "ext:pdf": "plugin:pdf" },
      {
        "ext:md": "plugin:missing",
        "name:Dockerfile": "plugin:all-any",
        "ext:": "plugin:empty-ext",
      },
    ];
    const choices: readonly (string | null | undefined)[] = [
      undefined,
      null,
      "plugin:dup",
      "builtin:floor-last",
      "plugin:missing",
    ];

    // Warm pass (reusing `catalog` to exercise WeakMap cache)
    for (const path of paths) {
      for (const kind of kinds) {
        for (const associations of associationSets) {
          for (const choice of choices) {
            const input = { file: { path, kind }, candidates: catalog, associations, choice };
            expect(resolveFilePanel(input)).toEqual(baselineResolveFilePanel(input));
          }
        }
      }
    }

    // Cold pass (fresh shallow copy per call)
    for (const path of paths) {
      const freshCatalog = [...catalog];
      const input = {
        file: { path, kind: "text" as const },
        candidates: freshCatalog,
        associations: { "name:README.MD": "plugin:dup", "ext:md": "builtin:md" },
        choice: null,
      };
      expect(resolveFilePanel(input)).toEqual(baselineResolveFilePanel(input));
    }
  });
});
