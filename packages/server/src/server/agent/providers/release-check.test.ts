import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import { fetchReleaseField } from "./release-check.js";

async function latestTag({
  status,
  remaining,
  location = "/openai/codex/releases/tag/rust-v0.178.0",
}: {
  status: number;
  remaining: string;
  location?: string;
}) {
  const page = "/openai/codex/releases/latest";
  const server = createServer((request, response) => {
    if (request.url === "/api/latest") {
      response.writeHead(status, { "X-RateLimit-Remaining": remaining });
      response.end(JSON.stringify({ tag_name: "rust-v0.177.0" }));
    } else if (request.url === page && request.method === "HEAD") {
      response.writeHead(302, { Location: location });
      response.end();
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    return await fetchReleaseField({
      url: origin + "/api/latest",
      field: "tag_name",
      githubReleasePage: origin + page,
      signal: AbortSignal.timeout(5000),
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test("reads the public release tag when GitHub throttles the Codex update check", async () => {
  await expect(latestTag({ status: 403, remaining: "0" })).resolves.toBe("rust-v0.178.0");
});

test("uses a successful API result even when it consumes the last request", async () => {
  await expect(latestTag({ status: 200, remaining: "0" })).resolves.toBe("rust-v0.177.0");
});

test("keeps other forbidden responses as errors", async () => {
  await expect(latestTag({ status: 403, remaining: "5" })).rejects.toThrow("returned 403");
});

test("rejects a redirect to a different repository", async () => {
  await expect(
    latestTag({
      status: 429,
      remaining: "0",
      location: "/other/repo/releases/tag/rust-v1.2.3",
    }),
  ).rejects.toThrow("did not redirect");
});

test("rejects a matching tag path on a different origin", async () => {
  await expect(
    latestTag({
      status: 403,
      remaining: "0",
      location: "https://example.org/openai/codex/releases/tag/rust-v1.2.3",
    }),
  ).rejects.toThrow("did not redirect");
});
