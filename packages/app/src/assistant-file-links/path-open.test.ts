import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveInlinePathOpen } from "./path-open";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("distinguishes dotted and extensionless folders from files using the filesystem", async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "folder-link-"));
  roots.push(workspaceRoot);
  await mkdir(path.join(workspaceRoot, "docs/guides"), { recursive: true });
  await mkdir(path.join(workspaceRoot, "docs/reports.v1"));
  await writeFile(path.join(workspaceRoot, "Makefile"), "all:\n");
  await writeFile(path.join(workspaceRoot, "README.md"), "# Readme\n");
  const client = {
    listDirectory: (root: string, file: string) => readdir(path.resolve(root, file)),
  };
  for (const file of ["docs/guides", "docs/reports.v1"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: "docs", workspaceRoot, client }),
    ).resolves.toEqual({ kind: "directory", directoryPath: file });
  }
  for (const file of ["Makefile", "README.md", "missing.md"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: ".", workspaceRoot, client }),
    ).resolves.toEqual({ kind: "file" });
  }
});

it("preserves explicit directory destinations and file line references", async () => {
  const workspaceRoot = "/repo";
  await expect(
    resolveInlinePathOpen({ directory: "docs/guides", workspaceRoot, client: null }),
  ).resolves.toEqual({ kind: "directory", directoryPath: "docs/guides" });
  await expect(
    resolveInlinePathOpen({
      file: "docs/guides",
      directory: "docs",
      lineStart: 12,
      workspaceRoot,
      client: null,
    }),
  ).resolves.toEqual({ kind: "file" });
});

it("keeps unavailable probes and external paths on the existing file-open path", async () => {
  for (const file of ["Makefile", "/external/folder", "C:/external/folder"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: ".", workspaceRoot: "/repo", client: null }),
    ).resolves.toEqual({ kind: "file" });
  }
});

it("opens an existing absolute folder outside the workspace without a trailing slash", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "outside-folder-link-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "workspace");
  const folder = path.join(root, "reports").split(path.sep).join("/");
  const file = path.join(root, "notes.txt").split(path.sep).join("/");
  await mkdir(workspaceRoot);
  await mkdir(folder);
  await writeFile(file, "notes");

  const { classifyForResolution } = await import("./resolver");
  const { resolveInlinePathDestination } = await import("./path-open");
  const client = {
    listDirectory: (cwd: string, requestedPath: string) => {
      const absolute = path.resolve(cwd, requestedPath);
      if (path.relative(cwd, absolute).split(path.sep)[0] === "..") {
        throw new Error("Access outside of workspace is not allowed");
      }
      return readdir(absolute);
    },
    getDirectorySuggestions: async () => ({ entries: [], error: null }),
  };
  const destination = async (href: string) => {
    const resolution = classifyForResolution({ href, text: "Open path" }, { workspaceRoot });
    if (resolution.kind !== "resolved" || resolution.value.kind !== "file") {
      throw new Error("Expected an explicit path link");
    }
    return resolveInlinePathDestination({ target: resolution.value.target, workspaceRoot, client });
  };

  await expect(destination(file)).resolves.toMatchObject({
    kind: "file",
    location: { path: file },
  });
  await expect(destination(folder + "/")).resolves.toEqual({
    kind: "outsideDirectory",
    path: folder,
  });
  await expect(destination(folder)).resolves.toEqual({ kind: "outsideDirectory", path: folder });
});

it.each([
  ["./docs/guides", "docs/guides"],
  ["./docs/guides/", "docs/guides"],
  ["./docs/reports.v1", "docs/reports.v1"],
  ["./.github/workflows", ".github/workflows"],
  ["docs/guides", "docs/guides"],
  ["docs/guides/", "docs/guides"],
  ["docs/指南", "docs/指南"],
  ["examples/next.js/", "examples/next.js"],
  ["examples/next.js", "examples/next.js"],
])("opens the chat link %s as a folder, not a same-named nested file", async (link, folder) => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "chat-folder-link-"));
  roots.push(workspaceRoot);
  await mkdir(path.join(workspaceRoot, folder), { recursive: true });

  const { classifyForResolution } = await import("./resolver");
  const { createInlinePathOpener } = await import("./path-open");
  const opened: Array<{ kind: "file" | "folder" | "outsideFolder"; path: string }> = [];
  const opener = createInlinePathOpener({
    workspaceRoot,
    resolveRelativeFiles: true,
    client: {
      listDirectory: (cwd: string, requestedPath: string) =>
        readdir(path.resolve(cwd, requestedPath)),
      getDirectorySuggestions: async () => ({
        entries: [{ path: `repo-a/${folder}`, kind: "file" as const }],
        error: null,
      }),
    },
    openFile: (location) => {
      opened.push({ kind: "file", path: location.path });
    },
    openDirectory: (directory) => {
      opened.push({ kind: "folder", path: directory });
    },
    openOutsideDirectory: (directory) => {
      opened.push({ kind: "outsideFolder", path: directory });
    },
  });
  // Markdown hands the resolver a percent-encoded href.
  const resolution = classifyForResolution(
    { href: encodeURI(link), text: "Open folder" },
    { workspaceRoot },
  );
  if (resolution.kind !== "resolved" || resolution.value.kind !== "file") {
    throw new Error("Expected an explicit path link");
  }

  await opener.open(resolution.value.target, "preferred");

  expect(opened).toEqual([{ kind: "folder", path: folder }]);
});

it("ignores an older probe after a newer file link opens", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  let rejectProbe!: (error: Error) => void;
  const pendingProbe = new Promise<never>((_, reject) => {
    rejectProbe = reject;
  });
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client: {
      listDirectory: () => pendingProbe,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const first = opener.open({ raw: "./first.md", path: "/repo/first.md" }, "preferred");
  await opener.open({ raw: "./second.md:2", path: "/repo/second.md", lineStart: 2 }, "preferred");
  rejectProbe(new Error("Not a directory"));
  await first;
  expect(opened).toEqual(["second.md"]);
});

it("ignores a pending probe when its view is left", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  let resolveProbe!: (value: unknown) => void;
  const pendingProbe = new Promise((resolve) => {
    resolveProbe = resolve;
  });
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client: {
      listDirectory: () => pendingProbe,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const pending = opener.open({ raw: "./docs", path: "/repo/docs" }, "preferred");
  opener.cancel();
  resolveProbe({});
  await pending;
  expect(opened).toEqual([]);
});

it("sends folders outside the workspace away from the workspace Files panel", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const workspaceFolders: string[] = [];
  const outsideFolders: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/Users/me/repo",
    client: null,
    openFile: () => {},
    openDirectory: (directory) => {
      workspaceFolders.push(directory);
    },
    openOutsideDirectory: (directory) => {
      outsideFolders.push(directory);
    },
  });
  for (const raw of ["~/Downloads/contracts/", "/tmp/reports/", "/Users/me/repo/docs/"]) {
    await opener.open({ raw, path: raw }, "preferred");
  }
  expect(outsideFolders).toEqual(["~/Downloads/contracts", "/tmp/reports"]);
  expect(workspaceFolders).toEqual(["docs"]);
});

it("keeps a later selection when an earlier nested-file lookup finishes last", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const lookup = Promise.withResolvers<{
    entries: Array<{ path: string; kind: "file" }>;
    error: null;
  }>();
  const queries: string[] = [];
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    resolveRelativeFiles: true,
    client: {
      listDirectory: async () => {
        throw new Error("Not a directory");
      },
      getDirectorySuggestions: async ({ query }: { query: string }) => {
        queries.push(query);
        return lookup.promise;
      },
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const earlier = opener.open(
    { raw: "schema/x.md:2", path: "/repo/schema/x.md", lineStart: 2 },
    "side",
  );
  await Promise.resolve();
  expect(queries).toEqual(["schema/x.md"]);
  await opener.open({ raw: "./guide.md:2", path: "/repo/guide.md", lineStart: 2 }, "side");
  lookup.resolve({ entries: [{ path: "repo-a/schema/x.md", kind: "file" }], error: null });
  await earlier;
  expect(opened).toEqual(["guide.md"]);
});

it("keeps resolved file paths and independent terminal clicks until cancellation", async () => {
  const { createInlinePathOpener } = await import("./path-open");
  const probe = Promise.withResolvers<never>();
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    preserveResolvedFilePath: true,
    pendingOpens: "all",
    client: {
      listDirectory: () => probe.promise,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => opened.push(location.path),
    openDirectory: (directory) => opened.push(directory),
    openOutsideDirectory: (directory) => opened.push(directory),
  });
  const first = opener.open({ raw: "a.ts", path: "/repo/a.ts" }, "side");
  await opener.open({ raw: "b.ts:42", path: "/repo/b.ts", lineStart: 42 }, "side");
  probe.reject(new Error("Not a directory"));
  await first;
  expect(opened).toEqual(["/repo/b.ts", "/repo/a.ts"]);

  const last = opener.open({ raw: "c.ts", path: "/repo/c.ts" }, "side");
  opener.cancel();
  await last;
  expect(opened).toHaveLength(2);
});

it.each([
  ["//localhost/C$/Repo/Example.txt", undefined, "Example.txt"],
  ["//LOCALHOST/c$/repo/Example.txt", undefined, "Example.txt"],
  ["file://localhost/C$/Repo/Example.txt", undefined, "Example.txt"],
  ["file://localhost/C$/Repo/Report%281%29", undefined, "Report(1)"],
  ["file://localhost/C$/Repo/My%20File.txt#L12", undefined, "My File.txt"],
  ["file://localhost/C$/repo/Example.txt", "\\\\localhost\\C$\\repo\\Example.txt", "Example.txt"],
  ["file://localhost/C$/Repo/100%25.txt", "\\\\localhost\\C$\\Repo\\100%25.txt", "100%25.txt"],
] as const)(
  "opens a chat link under the current UNC workspace: %s",
  async (href, text, expectedPath) => {
    const { classifyForResolution } = await import("./resolver");
    const { resolveInlinePathDestination } = await import("./path-open");
    const workspaceRoot = "\\\\localhost\\C$\\Repo";
    const result = classifyForResolution(
      text ? { href, text, sourceType: "inline-code" } : { href },
      { workspaceRoot },
    );
    if (result.kind !== "resolved" || result.value.kind !== "file") throw new Error(href);
    const destination = await resolveInlinePathDestination({
      target: result.value.target,
      workspaceRoot,
      client: null,
    });
    expect(destination).toMatchObject({
      kind: "file",
      location: { path: expectedPath, ...(href.endsWith("#L12") ? { lineStart: 12 } : {}) },
    });
  },
);

it.each([
  "file://localhost/C$/Repo/..:12",
  "//other/C$/Repo/Example.txt",
  "//localhost/D$/Repo/Example.txt",
  "//localhost/C$/Repo-other/Example.txt",
  "//localhost/C$/Repo/%2e%2e/Example.txt",
])("does not map a different UNC location into the workspace: %s", async (href) => {
  const { parseAssistantFileLink } = await import("./parse");
  expect(
    parseAssistantFileLink(href, { workspaceRoot: "//localhost/C$/Repo", decodeHref: true }),
  ).toBeNull();
});
