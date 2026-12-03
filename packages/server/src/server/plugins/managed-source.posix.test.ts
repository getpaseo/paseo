import { mkdir, rename, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runGitCommand } from "../../utils/run-git-command.js";
import { ManagedPluginSources } from "./managed-source.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRepository(): Promise<string> {
  const repository = await mkdtemp(path.join(tmpdir(), "paseo-plugin-git-repository-"));
  roots.push(repository);
  await runGitCommand(["init", "-b", "main"], { cwd: repository });
  await runGitCommand(["config", "user.name", "Paseo Tests"], { cwd: repository });
  await runGitCommand(["config", "user.email", "paseo@example.test"], { cwd: repository });
  await writeFile(
    path.join(repository, "paseo-plugin.json"),
    JSON.stringify({ id: "managed-example" }),
  );
  await writeFile(path.join(repository, "index.server.ts"), "export default () => () => {};\n");
  await commitAll(repository, "initial");
  return repository;
}

async function commitAll(repository: string, message: string): Promise<string> {
  await runGitCommand(["add", "-A"], { cwd: repository });
  await runGitCommand(["commit", "-m", message], { cwd: repository });
  const { stdout } = await runGitCommand(["rev-parse", "HEAD"], { cwd: repository });
  return stdout.trim();
}

/** Points https://github.com/fixture/repository.git at a local repository for the callback. */
async function withGitHubFixture(repository: string, run: () => Promise<void>): Promise<void> {
  const overlay = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/fixture/repository.git",
  };
  const previous = Object.fromEntries(Object.keys(overlay).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overlay);
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// These HTTP fixtures supply credentials in the URL. Ambient helpers can persist
// them and mutate shared Git config while other test files read it.
function withoutCredentialHelpers(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    // Credentialed clones replace GIT_CONFIG_COUNT for their URL rewrite. Parameters
    // survive that overlay and the empty helper resets Git's inherited helper list.
    process.env.GIT_CONFIG_PARAMETERS = [previous, "'credential.helper='"]
      .filter(Boolean)
      .join(" ");
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  };
}

describe("managed Git plugin sources", () => {
  it(
    "does not expose Git URL credentials when cloning fails",
    withoutCredentialHelpers(async () => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-git-home-"));
      roots.push(home);
      const sources = new ManagedPluginSources(home);

      // Own the failure response instead of relying on a closed port and OS connect timing.
      const server = createServer((_request, response) => {
        response.writeHead(500, { "Content-Type": "text/plain" });
        response.end("clone rejected for oauth2:super-secret\n");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      try {
        const failure = sources.prepareInstall({
          source: `git:http://oauth2:super-secret@127.0.0.1:${address.port}/missing.git`,
        });
        await expect(failure).rejects.toThrow("500");
        await expect(failure).rejects.toThrow("clone rejected for [redacted]:[redacted]");
        await expect(failure).rejects.not.toThrow(/oauth2|super-secret/);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }),
  );

  it("normalizes explicit GitHub and Git identifiers to the same Git source", async () => {
    const repository = await createRepository();
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-github-home-"));
    roots.push(home);
    await withGitHubFixture(repository, async () => {
      const sources = new ManagedPluginSources(home);
      for (const source of ["github:fixture/repository", "git:fixture/repository"]) {
        const candidate = await sources.prepareInstall({ source });
        expect(candidate.record).toMatchObject({
          kind: "git",
          remote: "https://github.com/fixture/repository.git",
        });
        await sources.discard(candidate);
      }
    });
  }, 30_000);

  it("pins a tag install to the tag instead of offering the default HEAD as its update", async () => {
    const repository = await createRepository();
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-git-home-"));
    roots.push(home);
    const remote = pathToFileURL(repository).href;
    const sources = new ManagedPluginSources(home);

    let candidate = await sources.prepareInstall({ source: `git:${remote}` });
    expect(candidate.defaultId).toBe("managed-example");
    candidate = await sources.place("managed-example", candidate);
    sources.commit("managed-example", candidate.record);
    const metadataPath = path.join(home, "plugins", "sources.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    delete metadata["managed-example"].kind;
    Object.assign(metadata["managed-example"], {
      commit: "obsolete",
      requestedRef: "v0",
      trackingBranch: "missing",
      checkoutRoot: "/obsolete",
    });
    await writeFile(metadataPath, JSON.stringify(metadata));
    expect(
      await new ManagedPluginSources(home).describe("managed-example", candidate.directory),
    ).toMatchObject({ identity: { kind: "git", remote } });

    if (candidate.record.kind !== "git") throw new Error("Expected Git source");
    const initial = (await sources.describe("managed-example", candidate.directory))
      .currentRevision!;
    await writeFile(
      path.join(repository, "index.server.ts"),
      "export default () => () => { new Date(); };\n",
    );
    const latest = await commitAll(repository, "update");
    const status = await sources.status("managed-example", candidate.directory);
    expect(status).toMatchObject({
      currentCommit: initial,
      latestCommit: latest,
      updateAvailable: true,
    });

    const preview = await new ManagedPluginSources(home).preview(
      "managed-example",
      candidate.directory,
    );
    expect(preview.outcome).toBe("update");
    const prepared = await sources.prepareUpdate(preview.proposal!, candidate.directory);
    const updated = await sources.place("managed-example", prepared);
    sources.commit("managed-example", updated.record);
    expect(await readFile(path.join(updated.directory, "index.server.ts"), "utf8")).toContain(
      "new Date",
    );
    expect(
      await new ManagedPluginSources(home).describe("managed-example", updated.directory),
    ).toMatchObject({ currentRevision: latest });
    expect(JSON.parse(await readFile(metadataPath, "utf8"))["managed-example"]).toEqual({
      kind: "git",
      remote,
    });

    await runGitCommand(["tag", "v1", initial], { cwd: repository });
    let tagged = await sources.prepareInstall({ source: remote, ref: "v1" });
    tagged = await sources.place("tagged-example", tagged);
    sources.commit("tagged-example", tagged.record);
    expect(await sources.status("tagged-example", tagged.directory)).toMatchObject({
      currentCommit: initial,
      latestCommit: initial,
      updateAvailable: false,
    });
    expect((await sources.preview("tagged-example", tagged.directory)).target).toMatchObject({
      commit: initial,
      ref: "v1",
    });
  }, 30_000);
  it("resolves branch, tag and commit installs against changed default HEAD and preserves the reviewed commit", async () => {
    const repository = await createRepository();
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-review-"));
    roots.push(home);
    const remote = pathToFileURL(repository).href;
    const initial = (await runGitCommand(["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
    await runGitCommand(["tag", "v1"], { cwd: repository });
    const sources = new ManagedPluginSources(home);
    const installations = [];
    for (const [index, ref] of [undefined, "main", "v1", initial].entries()) {
      const id = `review-${index}`;
      const candidate = await sources.place(
        id,
        await sources.prepareInstall({ source: remote, ref }),
      );
      sources.commit(id, candidate.record);
      installations.push({ id, candidate });
    }
    await runGitCommand(["checkout", "-b", "new-default"], { cwd: repository });
    await writeFile(path.join(repository, "revision.txt"), "reviewed");
    const reviewed = await commitAll(repository, "new default");
    const previews = await Promise.all(
      installations.map(({ id, candidate }) => sources.preview(id, candidate.directory)),
    );
    // Unpinned and commit-hash installs track the default branch; named-ref pins follow their own ref.
    const expectations = [
      { outcome: "update", target: { commit: reviewed } },
      { outcome: "current", target: { commit: initial, ref: "main" } },
      { outcome: "current", target: { commit: initial, ref: "v1" } },
      { outcome: "update", target: { commit: reviewed } },
    ];
    for (const [index, preview] of previews.entries())
      expect(preview).toMatchObject({
        outcome: expectations[index]!.outcome,
        current: { currentRevision: initial },
        target: expectations[index]!.target,
      });
    await writeFile(path.join(repository, "revision.txt"), "moved after review");
    const moved = await commitAll(repository, "move again");
    const restarted = new ManagedPluginSources(home);
    const { id, candidate } = installations[0]!;
    const updated = await restarted.place(
      id,
      await restarted.prepareUpdate(previews[0]!.proposal!, candidate.directory),
    );
    expect(await restarted.describe(id, updated.directory)).toEqual({
      identity: previews[0]!.current!.identity,
      currentRevision: reviewed,
    });
    expect(await readFile(path.join(updated.directory, "revision.txt"), "utf8")).toBe("reviewed");
    expect(await restarted.preview(id, updated.directory)).toMatchObject({
      target: { commit: moved },
    });
    await expect(
      restarted.assertCurrent(previews[0]!.proposal!, updated.directory),
    ).rejects.toThrow("changed since review");
    const sameRevision = await restarted.place(
      id,
      await restarted.prepareInstall({ source: remote, ref: initial }),
    );
    await expect(
      restarted.assertCurrent(previews[0]!.proposal!, sameRevision.directory),
    ).rejects.toThrow("changed since review");
    expect(
      await restarted.preview(id, updated.directory, { kind: "git", ref: initial.slice(0, 8) }),
    ).toMatchObject({ target: { commit: initial } });
  }, 30_000);
  it("keeps a branch-pinned install on its branch instead of proposing the default branch head as an update", async () => {
    const repository = await createRepository();
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-git-pin-"));
    roots.push(home);
    const remote = pathToFileURL(repository).href;
    const sources = new ManagedPluginSources(home);

    // The reported fork state: the default branch sits behind the fix branch the install pins to.
    await runGitCommand(["checkout", "-b", "fix/two"], { cwd: repository });
    await writeFile(path.join(repository, "fix.txt"), "pinned");
    const pinned = await commitAll(repository, "fix ahead of default");
    const candidate = await sources.place(
      "pinned",
      await sources.prepareInstall({ source: remote, ref: "fix/two" }),
    );
    sources.commit("pinned", candidate.record);
    const metadataPath = path.join(home, "plugins", "sources.json");
    expect(JSON.parse(await readFile(metadataPath, "utf8"))["pinned"]).toEqual({
      kind: "git",
      remote,
      ref: "fix/two",
    });

    // The default branch moving is not an update for the pinned install, even when it is behind the pin.
    await runGitCommand(["checkout", "main"], { cwd: repository });
    await writeFile(path.join(repository, "default.txt"), "default");
    const defaultHead = await commitAll(repository, "default branch moves");
    expect(await sources.preview("pinned", candidate.directory)).toMatchObject({
      outcome: "current",
      target: { commit: pinned, ref: "fix/two" },
    });

    // The pin advances when its own branch advances, and applying keeps the pin.
    await runGitCommand(["checkout", "fix/two"], { cwd: repository });
    await writeFile(path.join(repository, "fix.txt"), "pinned again");
    const ahead = await commitAll(repository, "fix branch advances");
    const preview = await sources.preview("pinned", candidate.directory);
    expect(preview).toMatchObject({
      outcome: "update",
      target: { commit: ahead, ref: "fix/two" },
    });
    const restarted = new ManagedPluginSources(home);
    const updated = await restarted.place(
      "pinned",
      await restarted.prepareUpdate(preview.proposal!, candidate.directory),
    );
    expect(await restarted.describe("pinned", updated.directory)).toMatchObject({
      currentRevision: ahead,
    });
    expect(JSON.parse(await readFile(metadataPath, "utf8"))["pinned"]).toEqual({
      kind: "git",
      remote,
      ref: "fix/two",
    });

    // An explicit --ref selection re-pins the install onto the chosen ref.
    const repin = await restarted.preview("pinned", updated.directory, {
      kind: "git",
      ref: "main",
    });
    expect(repin).toMatchObject({
      outcome: "update",
      target: { commit: defaultHead, ref: "main" },
    });
    const moved = await restarted.place(
      "pinned",
      await restarted.prepareUpdate(repin.proposal!, updated.directory),
    );
    sources.commit("pinned", moved.record);
    expect(JSON.parse(await readFile(metadataPath, "utf8"))["pinned"]).toEqual({
      kind: "git",
      remote,
      ref: "main",
    });
    expect(await restarted.describe("pinned", moved.directory)).toMatchObject({
      currentRevision: defaultHead,
    });
  }, 30_000);
  it(
    "uses retained acquisition remote when credential rewriting changes origin, preserving nested identity",
    withoutCredentialHelpers(async () => {
      const repository = await createRepository();
      const nested = path.join(repository, "plugins", "review");
      await mkdir(nested, { recursive: true });
      for (const name of ["paseo-plugin.json", "index.server.ts"])
        await rename(path.join(repository, name), path.join(nested, name));
      await commitAll(repository, "nested plugin");
      await runGitCommand(["update-server-info"], { cwd: repository });
      const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-credential-"));
      roots.push(home);
      const helper = path.join(home, "credential-helper.cjs");
      const helperCalls = path.join(home, "credential-helper-calls");
      const globalConfig = path.join(home, "gitconfig");
      await writeFile(
        helper,
        'require("node:fs").writeFileSync(process.argv[2], process.argv[3]);\n',
      );
      const helperCommand =
        "!" +
        [process.execPath, helper, helperCalls]
          .map((argument) => `'${argument.replaceAll("'", "'\\''")}'`)
          .join(" ");
      await writeFile(globalConfig, "");
      await runGitCommand(["config", "--file", globalConfig, "credential.helper", ""], {
        cwd: repository,
      });
      await runGitCommand(
        ["config", "--file", globalConfig, "--add", "credential.helper", helperCommand],
        { cwd: repository },
      );
      const server = createServer((request, response) => {
        const pathname = new URL(request.url!, "http://localhost").pathname;
        const file = path.resolve(repository, ".git", `.${pathname}`);
        if (!file.startsWith(path.join(repository, ".git") + path.sep)) {
          response.writeHead(404).end();
          return;
        }
        try {
          response.end(readFileSync(file));
        } catch {
          response.writeHead(404).end();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected HTTP port");
      const remote = `http://fixture:fake-secret@127.0.0.1:${address.port}/`;
      const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = globalConfig;
      try {
        const sources = new ManagedPluginSources(home);
        const candidate = await sources.place(
          "nested",
          await sources.prepareInstall({ source: remote, pluginPath: "plugins/review" }),
        );
        sources.commit("nested", candidate.record);
        expect(
          (
            await runGitCommand(["remote", "get-url", "origin"], { cwd: candidate.directory })
          ).stdout.trim(),
        ).toBe("https://paseo.invalid/plugin.git");
        const before = await sources.describe("nested", candidate.directory);
        expect(before.identity).toEqual({
          kind: "git",
          remote: `http://127.0.0.1:${address.port}/`,
          pluginPath: "plugins/review",
        });
        await writeFile(path.join(nested, "revision.txt"), "new");
        const latest = await commitAll(repository, "advance");
        await runGitCommand(["update-server-info"], { cwd: repository });
        const restarted = new ManagedPluginSources(home);
        const preview = await restarted.preview("nested", candidate.directory);
        expect(preview.target).toEqual({ kind: "git", commit: latest });
        const updated = await restarted.place(
          "nested",
          await restarted.prepareUpdate(preview.proposal!, candidate.directory),
        );
        expect(await restarted.describe("nested", updated.directory)).toEqual({
          identity: before.identity,
          currentRevision: latest,
        });
        expect(
          existsSync(helperCalls),
          "HTTP fixture must not invoke ambient credential helpers",
        ).toBe(false);
        // Verify the sentinel can run on this platform, so a broken executable
        // cannot make the no-invocation assertion pass without a working guard.
        await runGitCommand(["-c", `credential.helper=${helperCommand}`, "credential", "approve"], {
          cwd: repository,
          input: "protocol=http\nhost=127.0.0.1\nusername=fixture\npassword=fake-secret\n\n",
        });
        expect(await readFile(helperCalls, "utf8")).toBe("store");
      } finally {
        if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }),
    30_000,
  );
});

describe("registry plugin sources", () => {
  it("explains how to choose a revision when --ref is used with a registry id", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-ref-home-"));
    roots.push(home);
    const sources = new ManagedPluginSources(home);
    await expect(
      sources.prepareInstall({ source: "fixture/example", ref: "main" }),
    ).rejects.toThrow(
      "Registry installs pin the reviewed revision. Drop --ref, or install from an explicit github:owner/repository source to choose a revision.",
    );
  });

  it("names the registry URL and recovery steps when the registry fetch fails", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-offline-home-"));
    roots.push(home);
    const server = createServer((request) => request.socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    const url = `http://127.0.0.1:${address.port}`;
    try {
      const sources = new ManagedPluginSources(home, { defaultUrl: url });
      await expect(sources.prepareInstall({ source: "fixture/example" })).rejects.toThrow(
        `Could not reach plugin registry ${url}/plugins/fixture/example.json. Plugin fixture/example was not installed. Retry or use an explicit npm: or github: source.`,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("explains explicit local and GitHub sources when a registry ID is missing", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-missing-home-"));
    roots.push(home);
    const requests: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      requests.push(request.url);
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    try {
      const sources = new ManagedPluginSources(home, {
        defaultUrl: `http://127.0.0.1:${address.port}`,
      });
      await expect(sources.prepareInstall({ source: "fixture/missing" })).rejects.toThrow(
        "If you intended a local directory, use ./fixture/missing. If you intended a GitHub source, use git:fixture/missing, or a full Git URL for another Git host.",
      );
      expect(requests).toEqual(["/plugins/fixture/missing.json"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps explicit Git sources and persisted Git installs independent of the registry", async () => {
    const repository = await createRepository();
    const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-off-home-"));
    roots.push(home);
    const requests: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      requests.push(req.url);
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    try {
      await withGitHubFixture(repository, async () => {
        const sources = new ManagedPluginSources(home, {
          defaultUrl: `http://127.0.0.1:${address.port}`,
        });
        for (const source of [
          "git:fixture/repository",
          "https://github.com/fixture/repository.git",
        ]) {
          const candidate = await sources.place(
            "managed-example",
            await sources.prepareInstall({ source }),
          );
          expect(candidate.record).toEqual({
            kind: "git",
            remote: "https://github.com/fixture/repository.git",
          });
          sources.commit("managed-example", candidate.record);
          const restarted = new ManagedPluginSources(home, {
            defaultUrl: `http://127.0.0.1:${address.port}/changed`,
          });
          expect((await restarted.preview("managed-example", candidate.directory)).outcome).toBe(
            "current",
          );
          expect(
            (await restarted.describe("managed-example", candidate.directory)).identity,
          ).toEqual({
            kind: "git",
            remote: "https://github.com/fixture/repository.git",
            pluginPath: ".",
          });
          await sources.discard(candidate);
        }
      });
      expect(requests).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("installs a bare id from a private registry and polls its pin without install intent", async () => {
    const repository = await createRepository();
    await mkdir(path.join(repository, "packages/example"), { recursive: true });
    await rename(
      path.join(repository, "paseo-plugin.json"),
      path.join(repository, "packages/example/paseo-plugin.json"),
    );
    await rename(
      path.join(repository, "index.server.ts"),
      path.join(repository, "packages/example/index.server.ts"),
    );
    await commitAll(repository, "move plugin into monorepo");
    const revision = await runGitCommand(["rev-parse", "HEAD"], { cwd: repository });
    const commit = revision.stdout.trim();
    const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-home-"));
    roots.push(home);
    const requests: Array<{
      path: string | undefined;
      intent: string | string[] | undefined;
      authorization: string | undefined;
    }> = [];
    let missing = false;
    const server = createServer((req, res) => {
      requests.push({
        path: req.url,
        intent: req.headers["x-paseo-install"],
        authorization: req.headers.authorization,
      });
      if (missing) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          id: "acme/example",
          name: "Example",
          description: "Test",
          categories: [],
          author: { github: "acme" },
          repository: { url: "https://github.com/acme/example" },
          artifact: {
            kind: "git",
            remote: pathToFileURL(repository).href,
            commit,
            pluginPath: "packages/example",
          },
          media: [],
          submittedAt: "2026-10-03",
          reviewedAt: "2026-10-03",
          updatedAt: "2026-10-03",
          publishedAt: "2026-10-03",
          readme: "# Test",
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    const host = `127.0.0.1:${address.port}`;
    const url = `http://${host}/internal`;
    try {
      const sources = new ManagedPluginSources(home, {
        defaultUrl: url,
        registries: { [host]: { authorization: "Bearer test" } },
      });
      let candidate = await sources.prepareInstall({ source: "acme/example" });
      candidate = await sources.place("managed-example", candidate);
      expect(
        JSON.parse(await readFile(path.join(candidate.directory, "paseo-plugin.json"), "utf8")).id,
      ).toBe("managed-example");
      await sources.verifyCandidate("managed-example", candidate);
      sources.commit("managed-example", candidate.record);
      const restarted = new ManagedPluginSources(home, {
        defaultUrl: "http://127.0.0.1:1/changed",
        registries: { [host]: { authorization: "Bearer test" } },
      });
      const preview = await restarted.preview("managed-example", candidate.directory);
      expect(preview.outcome).toBe("current");
      expect(preview.current?.identity).toEqual({
        kind: "git",
        remote: pathToFileURL(repository).href,
        pluginPath: "packages/example",
        registry: { url, id: "acme/example" },
      });
      missing = true;
      await expect(restarted.preview("managed-example", candidate.directory)).rejects.toThrow(
        "Check that the installed plugin is still published in this registry before updating",
      );
      expect(requests).toEqual([
        { path: "/internal/plugins/acme/example.json", intent: "1", authorization: "Bearer test" },
        {
          path: "/internal/plugins/acme/example.json",
          intent: undefined,
          authorization: "Bearer test",
        },
        {
          path: "/internal/plugins/acme/example.json",
          intent: undefined,
          authorization: "Bearer test",
        },
      ]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        }),
      );
    }
  });
});

it("reads the registry directory and a listing with the registry's credentials, without install intent", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-browse-home-"));
  roots.push(home);
  const listing = {
    id: "acme/example",
    name: "Example",
    description: "Test",
    categories: ["tools"],
    author: { github: "acme" },
    repository: { url: "https://github.com/acme/example" },
    artifact: {
      kind: "git",
      remote: "https://github.com/acme/example.git",
      commit: "a".repeat(40),
    },
    media: [],
    submittedAt: "2026-10-03",
    reviewedAt: "2026-10-03",
    updatedAt: "2026-10-03",
    publishedAt: "2026-10-03",
  };
  const documents: Record<string, unknown> = {
    "/internal/index.json": {
      schemaVersion: 1,
      registry: { name: "Internal", url: "http://registry.test" },
      categories: [{ slug: "tools", label: "Tools" }],
      // A listing this host cannot read is left out; the rest stay browsable.
      plugins: [listing, { ...listing, id: "acme/future", artifact: { kind: "oci" } }],
      featured: ["acme/example"],
      generatedAt: "2026-10-03",
    },
    "/internal/plugins/acme/example.json": { ...listing, readme: "# Example" },
    "/internal/plugins/acme/other.json": { ...listing, readme: "# Example" },
  };
  const requests: Array<{ path?: string; intent?: string | string[]; authorization?: string }> = [];
  const server = createServer((req, res) => {
    requests.push({
      path: req.url,
      intent: req.headers["x-paseo-install"],
      authorization: req.headers.authorization,
    });
    const document = req.url ? documents[req.url] : undefined;
    if (!document) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing registry address");
  const host = `127.0.0.1:${address.port}`;
  try {
    const sources = new ManagedPluginSources(home, {
      defaultUrl: `http://${host}/internal/`,
      registries: { [host]: { authorization: "Bearer test" } },
    });
    const index = await sources.listRegistry();
    expect(index.plugins.map((plugin) => plugin.id)).toEqual(["acme/example"]);
    expect(index.featured).toEqual(["acme/example"]);
    expect((await sources.getRegistryPlugin("acme/example")).readme).toBe("# Example");
    await expect(sources.getRegistryPlugin("acme/other")).rejects.toThrow(
      "Registry returned a different plugin ID",
    );
    await expect(sources.getRegistryPlugin("acme/missing")).rejects.toThrow(
      "Plugin registry returned 404 for plugins/acme/missing.json",
    );
    await expect(sources.getRegistryPlugin("../index")).rejects.toThrow();
    expect(requests).toEqual([
      { path: "/internal/index.json", intent: undefined, authorization: "Bearer test" },
      {
        path: "/internal/plugins/acme/example.json",
        intent: undefined,
        authorization: "Bearer test",
      },
      {
        path: "/internal/plugins/acme/other.json",
        intent: undefined,
        authorization: "Bearer test",
      },
      {
        path: "/internal/plugins/acme/missing.json",
        intent: undefined,
        authorization: "Bearer test",
      },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("reports a misconfigured registry instead of asking the user to retry", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-browse-config-"));
  roots.push(home);
  const sources = new ManagedPluginSources(home, {
    defaultUrl: "http://registry.example",
    registries: { "registry.example": { authorization: "Bearer test" } },
  });
  await expect(sources.listRegistry()).rejects.toThrow("Registry credentials require HTTPS");
  await expect(sources.getRegistryPlugin("acme/example")).rejects.toThrow(
    "Registry credentials require HTTPS",
  );
});

it("installs and updates only pinned npm artifacts when npm is configured to omit registry URLs", async () => {
  const { startNpmRegistry, npmPluginPackages } =
    await import("../../../../../scripts/test-support/npm-registry.mjs");
  const { resolveNpm } = await import("./managed-source/npm.js");
  const npm = await startNpmRegistry(npmPluginPackages());
  const previous = process.env.npm_config_userconfig;
  await writeFile(npm.userconfig, "omit-lockfile-registry-resolved=true\n", { flag: "a" });
  process.env.npm_config_userconfig = npm.userconfig;
  const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-npm-"));
  roots.push(home);
  const intents: Array<string | string[] | undefined> = [];
  let pin = await resolveNpm("paseo-fixture-plugin", "1.0.0", home);
  const server = createServer((request, response) => {
    intents.push(request.headers["x-paseo-install"]);
    response.end(
      // Install reads only the ID and artifact, so the document omits the directory's display fields.
      JSON.stringify({
        id: "acme/example",
        artifact: { kind: "npm", package: "paseo-fixture-plugin", ...pin },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing registry address");
  const options = { defaultUrl: `http://127.0.0.1:${address.port}` };
  try {
    const sources = new ManagedPluginSources(home, options);
    const candidate = await sources.place(
      "example",
      await sources.prepareInstall({ source: "acme/example" }),
    );
    await sources.verifyCandidate("example", candidate);
    sources.commit("example", candidate.record);
    expect((await sources.describe("example", candidate.directory)).currentRevision).toBe("1.0.0");
    expect((await sources.preview("example", candidate.directory)).outcome).toBe("current");
    pin = await resolveNpm("paseo-fixture-plugin", "1.1.0", home);
    const restarted = new ManagedPluginSources(home, options);
    const preview = await restarted.preview("example", candidate.directory);
    expect(preview.target).toEqual({ kind: "npm", ...pin });
    expect(preview.outcome).toBe("update");
    const updated = await restarted.place(
      "example",
      await restarted.prepareUpdate(preview.proposal!, candidate.directory),
    );
    await restarted.verifyCandidate("example", updated);
    expect(updated.record.registry).toEqual({ url: options.defaultUrl, id: "acme/example" });
    expect(intents).toEqual(["1", undefined, undefined, undefined]);
    pin = { ...pin, integrity: "sha512-YWJj" };
    await expect(sources.prepareInstall({ source: "acme/example" })).rejects.toThrow(
      "changed since review",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await npm.close();
    if (previous === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = previous;
  }
}, 30_000);

it("installs a registry npm pin through the configured npm mirror", async () => {
  const { startNpmRegistry, npmPluginPackages } =
    await import("../../../../../scripts/test-support/npm-registry.mjs");
  const { readNpmArtifact, resolveNpm } = await import("./managed-source/npm.js");
  const mirror = await startNpmRegistry(npmPluginPackages());
  const previous = process.env.npm_config_userconfig;
  process.env.npm_config_userconfig = mirror.userconfig;
  // The public registry pins npmjs.org tarball URLs, which a mirror does not serve at the same path.
  const pin = {
    version: "1.0.0",
    resolved: "https://registry.npmjs.org/paseo-fixture-plugin/-/paseo-fixture-plugin-1.0.0.tgz",
    integrity: "",
  };
  const server = createServer((_request, response) => {
    response.end(
      JSON.stringify({
        id: "acme/example",
        artifact: { kind: "npm", package: "paseo-fixture-plugin", ...pin },
      }),
    );
  });
  try {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-registry-npm-mirror-"));
    roots.push(home);
    pin.integrity = (await resolveNpm("paseo-fixture-plugin", "1.0.0", home)).integrity;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    const sources = new ManagedPluginSources(home, {
      defaultUrl: `http://127.0.0.1:${address.port}`,
    });
    const candidate = await sources.place(
      "example",
      await sources.prepareInstall({ source: "acme/example" }),
    );
    await sources.verifyCandidate("example", candidate);
    sources.commit("example", candidate.record);
    expect((await sources.describe("example", candidate.directory)).currentRevision).toBe("1.0.0");
    expect(
      await readNpmArtifact(path.resolve(candidate.directory, "../.."), "paseo-fixture-plugin"),
    ).toEqual({ ...pin, resolved: `${mirror.url}/artifacts/1.tgz` });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mirror.close();
    if (previous === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = previous;
  }
}, 30_000);
