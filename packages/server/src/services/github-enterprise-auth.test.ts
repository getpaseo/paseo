import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { findExecutable } from "../executable-resolution/executable-resolution.js";
import {
  createGitHubService,
  GitHubAuthenticationError,
  probeGitHubHost,
} from "./github-service.js";

const exec = promisify(execFile);
const gh = await findExecutable("gh");

it.skipIf(!gh)("authenticates an Enterprise workspace with an expired inactive login", async () => {
  if (!gh) throw new Error("Missing GitHub CLI");
  const root = await mkdtemp(join(tmpdir(), "paseo-enterprise-auth-"));
  const host = "github.localhost";
  let activeLoginValid = true;
  const api = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (!activeLoginValid || request.headers.authorization !== "token active-test-token") {
      response.writeHead(401).end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }
    if (request.method === "POST") {
      const emptyPage = { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } };
      request.resume();
      response.end(
        JSON.stringify({
          data: {
            repository: {
              hasIssuesEnabled: true,
              issues: emptyPage,
              pullRequests: emptyPage,
            },
          },
        }),
      );
      return;
    }
    response.end(JSON.stringify({ login: "active" }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      api.once("error", reject);
      api.listen(0, "127.0.0.1", resolve);
    });
    const address = api.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing test API port");
    }
    const config = join(root, "gh");
    const cwd = join(root, "repo");
    await mkdir(config);
    await mkdir(cwd);
    await writeFile(
      join(config, "hosts.yml"),
      `${host}:
    user: active
    oauth_token: active-test-token
    users:
        active:
            oauth_token: active-test-token
        expired:
            oauth_token: expired-test-token
`,
    );
    vi.stubEnv("GH_CONFIG_DIR", config);
    vi.stubEnv("HTTP_PROXY", `http://127.0.0.1:${address.port}`);
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("GH_HOST", undefined);
    for (const token of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
    ]) {
      vi.stubEnv(token, undefined);
    }

    await exec("git", ["init", "--quiet"], { cwd });
    await exec("git", ["remote", "add", "origin", `https://${host}/org/repo.git`], { cwd });
    const activeUser = await exec(gh, ["api", "--hostname", host, "user"], { cwd });
    expect(JSON.parse(activeUser.stdout)).toEqual({ login: "active" });

    const service = createGitHubService();
    await expect(service.isAuthenticated({ cwd })).resolves.toBe(true);
    await expect(probeGitHubHost(host)).resolves.toBe(true);
    await expect(service.listPullRequests({ cwd })).resolves.toEqual([]);
    await expect(service.listIssues({ cwd })).resolves.toEqual([]);

    activeLoginValid = false;
    await expect(createGitHubService().isAuthenticated({ cwd })).rejects.toBeInstanceOf(
      GitHubAuthenticationError,
    );
    await expect(probeGitHubHost(host)).resolves.toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await rm(root, { force: true, recursive: true });
  }
});
