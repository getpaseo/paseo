import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchGitHubLatestReleaseTag } from "./release-check";

interface FakeGitHub {
  origin: string;
  apiHeaders: IncomingHttpHeaders[];
}

let server: Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function startFakeGitHub(apiStatus: number): Promise<FakeGitHub> {
  const apiHeaders: IncomingHttpHeaders[] = [];
  server = createServer((req, res) => {
    if (req.url === "/repos/openai/codex/releases/latest") {
      apiHeaders.push(req.headers);
      res.writeHead(apiStatus, { "Content-Type": "application/json" });
      res.end(
        apiStatus === 200
          ? JSON.stringify({ tag_name: "rust-v0.178.0" })
          : JSON.stringify({ message: "API rate limit exceeded" }),
      );
      return;
    }
    if (req.url === "/openai/codex/releases/latest") {
      res.writeHead(302, { Location: "/openai/codex/releases/tag/rust-v0.178.0" });
      res.end();
      return;
    }
    if (req.url === "/openai/codex/releases/tag/rust-v0.178.0") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html></html>");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, apiHeaders };
}

function lookup(github: FakeGitHub, env: NodeJS.ProcessEnv = {}) {
  return fetchGitHubLatestReleaseTag({
    repo: "openai/codex",
    signal: AbortSignal.timeout(5000),
    env,
    apiOrigin: github.origin,
    webOrigin: github.origin,
  });
}

describe("fetchGitHubLatestReleaseTag", () => {
  it("reads the tag from the REST API", async () => {
    const github = await startFakeGitHub(200);
    await expect(lookup(github)).resolves.toBe("rust-v0.178.0");
  });

  it("falls back to the releases page when the API is rate limited", async () => {
    const github = await startFakeGitHub(403);
    await expect(lookup(github)).resolves.toBe("rust-v0.178.0");
  });

  it("sends GITHUB_TOKEN, then GH_TOKEN, to the API", async () => {
    const github = await startFakeGitHub(200);
    await lookup(github, { GITHUB_TOKEN: "ghp_one", GH_TOKEN: "ghp_two" });
    await lookup(github, { GH_TOKEN: "ghp_two" });
    await lookup(github);
    expect(github.apiHeaders.map((headers) => headers.authorization)).toEqual([
      "Bearer ghp_one",
      "Bearer ghp_two",
      undefined,
    ]);
  });
});
