import { mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { runGitCommand } from "../../utils/run-git-command.js";
import { ManagedPluginSources } from "./managed-source.js";

async function createRepository(): Promise<string> {
  const repository = await createTempDir("paseo-plugin-git-repository-");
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

async function serveGitHttp({
  traffic,
  request,
  response,
  root,
}: {
  request: IncomingMessage;
  traffic: { bytes: number };
  response: ServerResponse;
  root: string;
}) {
  const url = new URL(request.url!, "http://localhost");
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers["content-type"],
      CONTENT_LENGTH: String(body.length),
      HTTP_GIT_PROTOCOL: request.headers["git-protocol"] as string | undefined,
    },
  });
  const closed = once(child, "close");
  let stdinError: Error | undefined;
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    // Windows reports EOF instead of EPIPE when writing to a closed child stdin pipe.
    if (error.code !== "EPIPE" && error.code !== "EOF" && error.code !== "ERR_STREAM_DESTROYED") {
      stdinError = error;
    }
  });
  if (!child.stdin.destroyed) {
    child.stdin.end(body);
  }
  const output: Buffer[] = [];
  for await (const chunk of child.stdout) output.push(chunk as Buffer);
  const [code] = await closed;
  if (stdinError) throw stdinError;
  const data = Buffer.concat(output);
  const end = data.indexOf("\r\n\r\n");
  if (code !== 0 || end < 0) throw new Error("git http-backend failed");
  for (const line of data.subarray(0, end).toString().split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") response.statusCode = Number(value.slice(0, 3));
    else response.setHeader(name, value);
  }
  traffic.bytes += data.length - end - 4;
  response.end(data.subarray(end + 4));
}

const GIT_FIXTURE_CREDENTIALS = "fixture:fake-secret";
const GIT_FIXTURE_AUTHORIZATION = `Basic ${Buffer.from(GIT_FIXTURE_CREDENTIALS).toString("base64")}`;

async function withGitFixtureServer(
  root: string,
  run: (fixture: {
    origin: string;
    authenticatedRemote: (repository: string) => string;
    authorization: string;
    posts: string[];
  }) => Promise<void>,
  traffic = { bytes: 0 },
): Promise<void> {
  const posts: string[] = [];
  const server = createServer((request, response) => {
    if (request.headers.authorization !== GIT_FIXTURE_AUTHORIZATION) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' }).end();
      return;
    }
    const url = new URL(request.url!, "http://localhost");
    if (request.method === "POST") posts.push(url.pathname);
    void serveGitHttp({ request, response, root, traffic }).catch(() =>
      response.writeHead(500).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Expected HTTP port");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await run({
      origin,
      authenticatedRemote: (repository) =>
        `http://${GIT_FIXTURE_CREDENTIALS}@127.0.0.1:${address.port}/${repository}`,
      authorization: GIT_FIXTURE_AUTHORIZATION,
      posts,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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
      const home = await createTempDir("paseo-plugin-git-home-");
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
    const home = await createTempDir("paseo-plugin-github-home-");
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

  it("downloads only the files of the installed commit, not every blob in history", async () => {
    const repository = await createRepository();
    // A file that exists only in history, like screenshots a plugin repository later dropped.
    await writeFile(path.join(repository, "history-only.bin"), "x".repeat(256 * 1024));
    await commitAll(repository, "add a large asset");
    const { stdout: historyBlob } = await runGitCommand(["rev-parse", "HEAD:history-only.bin"], {
      cwd: repository,
    });
    await unlink(path.join(repository, "history-only.bin"));
    await commitAll(repository, "drop the asset");
    await runGitCommand(["config", "uploadpack.allowFilter", "true"], { cwd: repository });
    await runGitCommand(["config", "uploadpack.allowAnySHA1InWant", "true"], { cwd: repository });
    const home = await createTempDir("paseo-plugin-git-home-");
    const sources = new ManagedPluginSources(home);

    let candidate = await sources.prepareInstall({
      source: `git:${pathToFileURL(repository).href}`,
    });
    candidate = await sources.place("managed-example", candidate);

    expect(await readFile(path.join(candidate.directory, "index.server.ts"), "utf8")).toContain(
      "export default",
    );
    const { stdout: checkoutRoot } = await runGitCommand(["rev-parse", "--show-toplevel"], {
      cwd: candidate.directory,
    });
    const { stdout: missing } = await runGitCommand(
      ["rev-list", "--objects", "--all", "--missing=print"],
      { cwd: checkoutRoot.trim() },
    );
    expect(missing.split("\n")).toContain(`?${historyBlob.trim()}`);
  }, 30_000);

  it("downloads only declared files for a Git plugin inside a repository", async () => {
    const repository = await createRepository();
    const plugin = path.join(repository, "plugins", "review");
    await mkdir(path.join(plugin, "src"), { recursive: true });
    await writeFile(
      path.join(plugin, "paseo-plugin.json"),
      JSON.stringify({ id: "review", gitFiles: ["index.server.ts", "src", "a file.txt"] }),
    );
    await writeFile(path.join(plugin, "index.server.ts"), "export default () => {};\n");
    await writeFile(path.join(plugin, "src", "needed.ts"), "export const needed = true;\n");
    await writeFile(path.join(plugin, "a file.txt"), "needed\n");
    await writeFile(path.join(plugin, "unused.bin"), "unneeded plugin file\n");
    await writeFile(path.join(repository, "unrelated.bin"), "unneeded repository file\n");
    const revision = await commitAll(repository, "nested plugin");
    const pluginBlob = (
      await runGitCommand(["rev-parse", `${revision}:plugins/review/unused.bin`], {
        cwd: repository,
      })
    ).stdout.trim();
    const otherBlob = (
      await runGitCommand(["rev-parse", `${revision}:unrelated.bin`], { cwd: repository })
    ).stdout.trim();
    await runGitCommand(["config", "uploadpack.allowFilter", "true"], { cwd: repository });
    const home = await createTempDir("paseo-plugin-sparse-home-");
    const sources = new ManagedPluginSources(home);
    let candidate = await sources.prepareInstall({
      source: `git:${pathToFileURL(repository).href}`,
      pluginPath: "plugins/review",
      ref: revision,
    });
    expect(await readFile(path.join(candidate.directory, "src", "needed.ts"), "utf8")).toContain(
      "needed",
    );
    expect(await readFile(path.join(candidate.directory, "a file.txt"), "utf8")).toBe("needed\n");
    expect(existsSync(path.join(candidate.directory, "unused.bin"))).toBe(false);
    expect(existsSync(path.join(candidate.versionRoot, "checkout", "unrelated.bin"))).toBe(false);
    const missing = (
      await runGitCommand(["rev-list", "--objects", "--all", "--missing=print"], {
        cwd: candidate.directory,
      })
    ).stdout.split("\n");
    expect(missing).toContain(`?${pluginBlob}`);
    expect(missing).toContain(`?${otherBlob}`);

    candidate = await sources.place("review", candidate);
    sources.commit("review", candidate.record);
    await writeFile(
      path.join(plugin, "paseo-plugin.json"),
      JSON.stringify({ id: "review", gitFiles: ["index.server.ts", "new.txt"] }),
    );
    await writeFile(path.join(plugin, "new.txt"), "new selection\n");
    const next = await commitAll(repository, "change selected files");
    const preview = await sources.preview("review", candidate.directory);
    expect(preview.target).toEqual({ kind: "git", commit: next });
    const updated = await sources.prepareUpdate(preview.proposal!, candidate.directory);
    expect(await readFile(path.join(updated.directory, "new.txt"), "utf8")).toBe("new selection\n");
    expect(existsSync(path.join(updated.directory, "src", "needed.ts"))).toBe(false);
    expect(await readFile(path.join(candidate.directory, "src", "needed.ts"), "utf8")).toContain(
      "needed",
    );
  }, 30_000);

  it("rejects a missing declared Git file without replacing the installed plugin", async () => {
    const repository = await createRepository();
    const home = await createTempDir("paseo-plugin-sparse-home-");
    const sources = new ManagedPluginSources(home);
    const remote = `git:${pathToFileURL(repository).href}`;
    let installed = await sources.prepareInstall({ source: remote });
    installed = await sources.place("managed-example", installed);
    sources.commit("managed-example", installed.record);
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({ id: "managed-example", gitFiles: ["missing.ts"] }),
    );
    await commitAll(repository, "invalid selection");
    const preview = await sources.preview("managed-example", installed.directory);
    await expect(sources.prepareUpdate(preview.proposal!, installed.directory)).rejects.toThrow(
      "Git plugin installation path does not exist: missing.ts",
    );
    expect(await readFile(path.join(installed.directory, "index.server.ts"), "utf8")).toContain(
      "export default",
    );
  }, 30_000);

  it.each(["main", "v1"])(
    "selects declared files from Git ref %s",
    async (ref) => {
      const repository = await createRepository();
      await writeFile(
        path.join(repository, "paseo-plugin.json"),
        JSON.stringify({ id: "managed-example", gitFiles: ["index.server.ts"] }),
      );
      await writeFile(path.join(repository, "unused.txt"), "not needed");
      await commitAll(repository, "select files");
      await runGitCommand(["tag", "v1"], { cwd: repository });
      const home = await createTempDir("paseo-plugin-ref-home-");
      const sources = new ManagedPluginSources(home);
      const candidate = await sources.prepareInstall({
        source: `git:${pathToFileURL(repository).href}`,
        ref,
      });
      expect(candidate.defaultId).toBe("managed-example");
      expect(existsSync(path.join(candidate.directory, "index.server.ts"))).toBe(true);
      expect(existsSync(path.join(candidate.directory, "unused.txt"))).toBe(false);
    },
    30_000,
  );

  it("retains all files when a Git plugin has no file list", async () => {
    const repository = await createRepository();
    await writeFile(path.join(repository, "extra.txt"), "kept");
    await commitAll(repository, "extra file");
    const home = await createTempDir("paseo-plugin-full-home-");
    const sources = new ManagedPluginSources(home);
    const candidate = await sources.prepareInstall({
      source: `git:${pathToFileURL(repository).href}`,
    });
    expect(await readFile(path.join(candidate.directory, "extra.txt"), "utf8")).toBe("kept");
  }, 30_000);

  it("continues to install a plugin with a symlinked manifest", async () => {
    const repository = await createRepository();
    await rename(
      path.join(repository, "paseo-plugin.json"),
      path.join(repository, "manifest.json"),
    );
    await symlink("manifest.json", path.join(repository, "paseo-plugin.json"));
    await commitAll(repository, "symlinked manifest");
    const home = await createTempDir("paseo-plugin-symlink-home-");
    const sources = new ManagedPluginSources(home);
    const candidate = await sources.prepareInstall({
      source: `git:${pathToFileURL(repository).href}`,
    });
    expect(candidate.defaultId).toBe("managed-example");
    expect(await readFile(path.join(candidate.directory, "index.server.ts"), "utf8")).toContain(
      "export default",
    );
  }, 30_000);

  it("initializes a selected submodule", async () => {
    const repository = await createRepository();
    const module = await createRepository();
    await runGitCommand(
      [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        pathToFileURL(module).href,
        "module",
      ],
      { cwd: repository },
    );
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({ id: "managed-example", gitFiles: ["index.server.ts", "module"] }),
    );
    await commitAll(repository, "select submodule");
    const home = await createTempDir("paseo-plugin-submodule-home-");
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = [previous, "'protocol.file.allow=always'"]
      .filter(Boolean)
      .join(" ");
    try {
      const sources = new ManagedPluginSources(home);
      const candidate = await sources.prepareInstall({
        source: `git:${pathToFileURL(repository).href}`,
      });
      expect(
        await readFile(path.join(candidate.directory, "module", "index.server.ts"), "utf8"),
      ).toContain("export default");
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  }, 30_000);

  it("continues to install a plugin located inside a Git submodule", async () => {
    const repository = await createRepository();
    const module = await createRepository();
    await runGitCommand(
      [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        pathToFileURL(module).href,
        "module",
      ],
      { cwd: repository },
    );
    await commitAll(repository, "add plugin submodule");
    const home = await createTempDir("paseo-plugin-submodule-home-");
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = [previous, "'protocol.file.allow=always'"]
      .filter(Boolean)
      .join(" ");
    try {
      const sources = new ManagedPluginSources(home);
      const candidate = await sources.prepareInstall({
        source: `git:${pathToFileURL(repository).href}`,
        pluginPath: "module",
      });
      expect(candidate.defaultId).toBe("managed-example");
      expect(await readFile(path.join(candidate.directory, "index.server.ts"), "utf8")).toContain(
        "export default",
      );
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  }, 30_000);

  it("transfers fewer bytes when current files are excluded", async () => {
    const repository = await createRepository();
    const bytes = Buffer.alloc(512 * 1024);
    let state = 0x12345678;
    for (let i = 0; i < bytes.length; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      bytes[i] = state & 255;
    }
    await writeFile(path.join(repository, "unused.bin"), bytes);
    const baseline = await commitAll(repository, "full checkout");
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({ id: "managed-example", gitFiles: ["index.server.ts"] }),
    );
    const selected = await commitAll(repository, "select plugin files");
    const root = await createTempDir("paseo-plugin-transfer-");
    await runGitCommand(["clone", "--bare", repository, "plugin.git"], { cwd: root });
    await runGitCommand(
      ["--git-dir", path.join(root, "plugin.git"), "config", "uploadpack.allowFilter", "true"],
      { cwd: root },
    );
    const traffic = { bytes: 0 };

    const home = await createTempDir("paseo-plugin-transfer-home-");
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = [previous, "'credential.helper='"]
      .filter(Boolean)
      .join(" ");
    try {
      await withGitFixtureServer(
        root,
        async ({ authenticatedRemote }) => {
          const remote = authenticatedRemote("plugin.git");
          const sources = new ManagedPluginSources(home);
          const full = await sources.prepareInstall({ source: remote, ref: baseline });
          expect(existsSync(path.join(full.directory, "unused.bin"))).toBe(true);
          const fullBytes = traffic.bytes;
          const sparse = await sources.prepareInstall({ source: remote, ref: selected });
          expect(existsSync(path.join(sparse.directory, "unused.bin"))).toBe(false);
          const sparseBytes = traffic.bytes - fullBytes;
          expect(fullBytes - sparseBytes).toBeGreaterThan(256 * 1024);
          console.log(`Git HTTP fixture: full ${fullBytes} bytes; selected ${sparseBytes} bytes`);
        },
        traffic,
      );
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  }, 30_000);

  it("retains full history objects for credentialed installs without gitFiles so builds can run git log -p", async () => {
    const repository = await createRepository();
    await writeFile(path.join(repository, "changelog-source.txt"), "first entry\n");
    await commitAll(repository, "add history entry");
    await writeFile(path.join(repository, "changelog-source.txt"), "second entry\n");
    await commitAll(repository, "update history entry");
    const root = await createTempDir("paseo-plugin-credential-history-");
    await runGitCommand(["clone", "--bare", repository, "plugin.git"], { cwd: root });
    const bare = path.join(root, "plugin.git");
    await runGitCommand(["--git-dir", bare, "config", "uploadpack.allowFilter", "true"], {
      cwd: bare,
    });

    const home = await createTempDir("paseo-plugin-credential-history-home-");
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = [previous, "'credential.helper='"]
      .filter(Boolean)
      .join(" ");
    try {
      await withGitFixtureServer(root, async ({ authenticatedRemote }) => {
        const remote = authenticatedRemote("plugin.git");
        const sources = new ManagedPluginSources(home);
        let candidate = await sources.prepareInstall({ source: remote });
        candidate = await sources.place("managed-example", candidate);
        sources.commit("managed-example", candidate.record);

        const log = await runGitCommand(["log", "-p", "--", "changelog-source.txt"], {
          cwd: candidate.directory,
        });
        expect(log.stdout).toContain("first entry");
        expect(log.stdout).toContain("second entry");
        const config = await readFile(path.join(candidate.directory, ".git", "config"), "utf8");
        expect(config).not.toContain("partialclonefilter");
      });
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  }, 30_000);

  it("fetches filtered checkout blobs for credentialed Git installs and updates", async () => {
    const repository = await createRepository();
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({ id: "managed-example", gitFiles: ["index.server.ts"] }),
    );
    await commitAll(repository, "declare installation files");
    const root = await createTempDir("paseo-plugin-smart-http-");
    await runGitCommand(["clone", "--bare", repository, "plugin.git"], { cwd: root });
    const bare = path.join(root, "plugin.git");
    await runGitCommand(["--git-dir", bare, "config", "uploadpack.allowFilter", "true"], {
      cwd: root,
    });
    const home = await createTempDir("paseo-plugin-credential-filter-");
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = [previous, "'credential.helper='"]
      .filter(Boolean)
      .join(" ");
    try {
      await withGitFixtureServer(root, async ({ authenticatedRemote, posts }) => {
        const remote = authenticatedRemote("plugin.git");
        const sources = new ManagedPluginSources(home);
        let candidate = await sources.prepareInstall({ source: remote });
        candidate = await sources.place("managed-example", candidate);
        sources.commit("managed-example", candidate.record);
        expect(await readFile(path.join(candidate.directory, "index.server.ts"), "utf8")).toContain(
          "export default",
        );
        expect(posts.length).toBeGreaterThanOrEqual(2);
        expect(new Set(posts)).toEqual(new Set(["/plugin.git/git-upload-pack"]));
        const installFetches = posts.length;
        const config = await readFile(path.join(candidate.directory, ".git", "config"), "utf8");
        expect(config).not.toContain(GIT_FIXTURE_CREDENTIALS);
        expect(config).toContain("https://paseo.invalid/plugin.git");
        expect(config).toContain("partialclonefilter = blob:none");

        await writeFile(
          path.join(repository, "index.server.ts"),
          "export default () => 'updated';\n",
        );
        const revision = await commitAll(repository, "update");
        await runGitCommand(["push", bare, "main"], { cwd: repository });
        const preview = await sources.preview("managed-example", candidate.directory);
        expect(preview.target).toEqual({ kind: "git", commit: revision });
        const updated = await sources.prepareUpdate(preview.proposal!, candidate.directory);
        expect(await readFile(path.join(updated.directory, "index.server.ts"), "utf8")).toContain(
          "updated",
        );
        expect(posts.length - installFetches).toBeGreaterThanOrEqual(2);
      });
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  }, 30_000);

  it("handles early exit from git http-backend without an unhandled EPIPE", async () => {
    const root = await createTempDir("paseo-plugin-smart-http-missing-");
    await withGitFixtureServer(root, async ({ origin, authorization }) => {
      const response = await fetch(`${origin}/missing.git/git-upload-pack`, {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/x-git-upload-pack-request",
        },
        body: Buffer.alloc(1024 * 1024, "a"),
      });
      expect(response.status).toBe(404);
    });
  });

  it("rejects updating to a reviewed commit after the remote amends it away", async () => {
    const repository = await createRepository();
    const home = await createTempDir("paseo-plugin-git-home-");
    const remote = pathToFileURL(repository).href;
    const sources = new ManagedPluginSources(home);

    let candidate = await sources.prepareInstall({ source: `git:${remote}` });
    candidate = await sources.place("managed-example", candidate);
    sources.commit("managed-example", candidate.record);

    await writeFile(path.join(repository, "index.server.ts"), "export default () => 'v2';\n");
    await commitAll(repository, "update v2");
    const preview = await sources.preview("managed-example", candidate.directory);
    expect(preview.outcome).toBe("update");

    // Rewriting the commit without running gc leaves the unreferenced commit in the remote's
    // object store; revision resolution must not lazily fetch commits absent from remote refs.
    await writeFile(
      path.join(repository, "index.server.ts"),
      "export default () => 'v2-amended';\n",
    );
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "--amend", "-m", "update v2 amended"], { cwd: repository });

    await expect(sources.prepareUpdate(preview.proposal!, candidate.directory)).rejects.toThrow(
      /Git command failed/,
    );
  }, 30_000);

  it("offers current default HEAD after installing a tag", async () => {
    const repository = await createRepository();
    const home = await createTempDir("paseo-plugin-git-home-");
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
      latestCommit: latest,
      updateAvailable: true,
    });
  }, 30_000);
  it("resolves branch, tag and commit installs against changed default HEAD and preserves the reviewed commit", async () => {
    const repository = await createRepository();
    const home = await createTempDir("paseo-plugin-review-");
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
    for (const preview of previews)
      expect(preview).toMatchObject({
        outcome: "update",
        current: { currentRevision: initial },
        target: { commit: reviewed },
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
      const home = await createTempDir("paseo-plugin-credential-");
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
    const home = await createTempDir("paseo-registry-ref-home-");
    const sources = new ManagedPluginSources(home);
    await expect(
      sources.prepareInstall({ source: "fixture/example", ref: "main" }),
    ).rejects.toThrow(
      "Registry installs pin the reviewed revision. Drop --ref, or install from an explicit github:owner/repository source to choose a revision.",
    );
  });

  it("names the registry URL and recovery steps when the registry fetch fails", async () => {
    const home = await createTempDir("paseo-registry-offline-home-");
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
    const home = await createTempDir("paseo-registry-missing-home-");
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
    const home = await createTempDir("paseo-registry-off-home-");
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
    const home = await createTempDir("paseo-registry-home-");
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
  const home = await createTempDir("paseo-registry-browse-home-");
  const listing = {
    id: "acme/example",
    name: "Example",
    description: "Test",
    requirements: { paseo: ">=0.18.2", app: ">=0.12.0" },
    categories: ["tools"],
    author: { github: "acme" },
    repository: { url: "https://github.com/acme/example" },
    artifact: {
      kind: "git",
      remote: "https://github.com/acme/example.git",
      commit: "a".repeat(40),
      tag: "v1.0.0",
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
    expect(index.plugins[0]?.requirements).toEqual({ paseo: ">=0.18.2", app: ">=0.12.0" });
    expect(index.plugins[0]?.artifact).toMatchObject({ kind: "git", tag: "v1.0.0" });
    expect(index.featured).toEqual(["acme/example"]);
    const detail = await sources.getRegistryPlugin("acme/example");
    expect(detail.readme).toBe("# Example");
    expect(detail.requirements).toEqual({ paseo: ">=0.18.2", app: ">=0.12.0" });
    expect(detail.artifact).toMatchObject({ kind: "git", tag: "v1.0.0" });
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
  const home = await createTempDir("paseo-registry-browse-config-");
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
  const home = await createTempDir("paseo-registry-npm-");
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
    const home = await createTempDir("paseo-registry-npm-mirror-");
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

it("reports installed-newer for direct git ancestor HEAD, update for explicit ref, diverged HEAD, and forward updates", async () => {
  const repository = await createRepository();
  const home = await createTempDir("paseo-direct-git-outcomes-");
  const remote = pathToFileURL(repository).href;
  const c1 = (await runGitCommand(["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
  await writeFile(path.join(repository, "revision.txt"), "c2");
  const c2 = await commitAll(repository, "c2");
  const sources = new ManagedPluginSources(home);

  const forward = await sources.place(
    "forward",
    await sources.prepareInstall({ source: remote, ref: c1 }),
  );
  sources.commit("forward", forward.record);
  const forwardPreview = await sources.preview("forward", forward.directory);
  expect(forwardPreview.outcome).toBe("update");
  expect(forwardPreview.proposal).toBeDefined();

  const installed = await sources.place(
    "direct",
    await sources.prepareInstall({ source: remote, ref: c2 }),
  );
  sources.commit("direct", installed.record);

  await runGitCommand(["reset", "--hard", c1], { cwd: repository });
  const ancestorPreview = await sources.preview("direct", installed.directory);
  expect(ancestorPreview.outcome).toBe("installed-newer");
  expect(ancestorPreview.proposal).toBeUndefined();

  const explicitPreview = await sources.preview("direct", installed.directory, {
    kind: "git",
    ref: c1,
  });
  expect(explicitPreview.outcome).toBe("update");
  expect(explicitPreview.proposal).toBeDefined();

  await writeFile(path.join(repository, "revision.txt"), "diverged");
  await commitAll(repository, "diverged");
  const divergedPreview = await sources.preview("direct", installed.directory);
  expect(divergedPreview.outcome).toBe("update");
  expect(divergedPreview.proposal).toBeDefined();
}, 30_000);

it("reports installed-newer when a registry git pin is an ancestor of installed, and update for forward", async () => {
  const repository = await createRepository();
  const home = await createTempDir("paseo-registry-git-outcomes-");
  const remote = pathToFileURL(repository).href;
  const c1 = (await runGitCommand(["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
  await writeFile(path.join(repository, "revision.txt"), "c2");
  const c2 = await commitAll(repository, "c2");

  let pinnedCommit = c1;
  const server = createServer((_request, response) => {
    response.end(
      JSON.stringify({
        id: "acme/example",
        artifact: { kind: "git", remote, commit: pinnedCommit },
      }),
    );
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    const sources = new ManagedPluginSources(home, {
      defaultUrl: `http://127.0.0.1:${address.port}`,
    });

    const atC1 = await sources.place(
      "git-forward",
      await sources.prepareInstall({ source: "acme/example" }),
    );
    sources.commit("git-forward", atC1.record);
    pinnedCommit = c2;
    const forwardPreview = await sources.preview("git-forward", atC1.directory);
    expect(forwardPreview.outcome).toBe("update");
    expect(forwardPreview.proposal).toBeDefined();

    const atC2 = await sources.place(
      "git-newer",
      await sources.prepareInstall({ source: "acme/example" }),
    );
    sources.commit("git-newer", atC2.record);
    pinnedCommit = c1;
    const newerPreview = await sources.preview("git-newer", atC2.directory);
    expect(newerPreview.outcome).toBe("installed-newer");
    expect(newerPreview.proposal).toBeUndefined();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30_000);

it("reports installed-newer when a registry npm pin is older than installed, and update for forward", async () => {
  const { startNpmRegistry, npmPluginPackages } =
    await import("../../../../../scripts/test-support/npm-registry.mjs");
  const { resolveNpm } = await import("./managed-source/npm.js");
  const packages = npmPluginPackages();
  packages.push({ ...packages[1]!, version: "2.0.0", tags: ["future"] });
  const npm = await startNpmRegistry(packages);
  const previous = process.env.npm_config_userconfig;
  process.env.npm_config_userconfig = npm.userconfig;

  let currentPin = { version: "1.0.0", resolved: "", integrity: "" };
  const server = createServer((_request, response) => {
    response.end(
      JSON.stringify({
        id: "acme/example",
        artifact: { kind: "npm", package: "paseo-fixture-plugin", ...currentPin },
      }),
    );
  });
  try {
    const home = await createTempDir("paseo-registry-npm-outcomes-");
    const v1 = await resolveNpm("paseo-fixture-plugin", "1.0.0", home);
    const v2 = await resolveNpm("paseo-fixture-plugin", "2.0.0", home);
    currentPin = v1;

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    const sources = new ManagedPluginSources(home, {
      defaultUrl: `http://127.0.0.1:${address.port}`,
    });

    const atV1 = await sources.place(
      "npm-forward",
      await sources.prepareInstall({ source: "acme/example" }),
    );
    sources.commit("npm-forward", atV1.record);
    currentPin = v2;
    const forwardPreview = await sources.preview("npm-forward", atV1.directory);
    expect(forwardPreview.outcome).toBe("update");
    expect(forwardPreview.proposal).toBeDefined();

    const atV2 = await sources.place(
      "npm-newer",
      await sources.prepareInstall({ source: "acme/example" }),
    );
    sources.commit("npm-newer", atV2.record);
    currentPin = v1;
    const newerPreview = await sources.preview("npm-newer", atV2.directory);
    expect(newerPreview.outcome).toBe("installed-newer");
    expect(newerPreview.proposal).toBeUndefined();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await npm.close();
    if (previous === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = previous;
  }
}, 30_000);
