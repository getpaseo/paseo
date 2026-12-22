import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DaemonClient } from "./test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Cloning by full remote URL is the path for every forge Paseo does not search — GitLab, Gitea,
 * Forgejo, self-hosted included — so the checkout name comes from the remote path and must be
 * judged as a directory name, not by GitHub's repository-name rules.
 */
describe("clone from any git host", () => {
  let root: string;
  let serveRoot: string;
  let server: http.Server;
  let port: number;
  let daemon: TestPaseoDaemon;
  let client: DaemonClient;

  async function makeServedRepository(name: string): Promise<void> {
    const work = join(root, `src-${name}`);
    await mkdir(work, { recursive: true });
    git(work, "init", "-b", "main");
    git(work, "config", "user.name", "QA");
    git(work, "config", "user.email", "qa@example.com");
    await writeFile(join(work, "hello.txt"), `content of ${name}\n`);
    git(work, "add", "hello.txt");
    git(work, "commit", "-m", `initial ${name}`);
    const bare = join(serveRoot, `${name}.git`);
    git(root, "clone", "--bare", work, bare);
    git(bare, "update-server-info");
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "clone-any-host-"));
    serveRoot = join(root, "serve");
    await mkdir(serveRoot, { recursive: true });
    await makeServedRepository("my-app");
    await makeServedRepository("weird+name");

    // Dumb-HTTP static service, which is all `git clone <http-url>` needs after update-server-info.
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const target = join(serveRoot, decodeURIComponent(url.pathname));
        if (!target.startsWith(serveRoot)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        res.end(await readFile(target));
      } catch {
        res.statusCode = 404;
        res.end("not found");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;

    daemon = await createTestPaseoDaemon();
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.21.0" });
    await client.connect();
  });

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    server?.close();
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it("clones from a non-GitHub host over HTTP and registers the project", async () => {
    const target = join(root, "checkouts");
    const response = await client.cloneGithubProject({
      repo: `http://127.0.0.1:${port}/my-app.git`,
      targetDirectory: target,
    });
    expect(response.error).toBeNull();
    expect(response.checkoutPath).toBe(join(target, "my-app"));
    expect(response.project?.projectRootPath).toBe(join(target, "my-app"));
    expect(await readFile(join(target, "my-app", "hello.txt"), "utf8")).toBe("content of my-app\n");
    expect(git(join(target, "my-app"), "remote", "get-url", "origin")).toBe(
      `http://127.0.0.1:${port}/my-app.git`,
    );
  });

  it("clones a repository whose name contains characters GitHub forbids", async () => {
    // GitLab and Gitea allow `+` in repository names; the checkout directory must accept one too.
    const target = join(root, "checkouts");
    const response = await client.cloneGithubProject({
      repo: `http://127.0.0.1:${port}/weird+name.git`,
      targetDirectory: target,
    });
    expect(response.error).toBeNull();
    expect(response.checkoutPath).toBe(join(target, "weird+name"));
    expect(await readFile(join(target, "weird+name", "hello.txt"), "utf8")).toBe(
      "content of weird+name\n",
    );
  });

  it("still rejects a remote whose final path segment cannot be a directory", async () => {
    const target = join(root, "checkouts");
    // URL parsing normalizes traversal away; scp-style remotes skip that parser, so the
    // validator is the backstop for a `..` segment there.
    const response = await client.cloneGithubProject({
      repo: "git@127.0.0.1:team/..",
      targetDirectory: target,
    });
    expect(response.error).toBe("Repository name contains invalid characters");
    expect(response.checkoutPath).toBeNull();
  });
});
