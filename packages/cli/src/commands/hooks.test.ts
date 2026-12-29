import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

async function withRecordingServer(
  run: (input: { url: string; requests: string[] }) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method ?? "UNKNOWN"} ${req.url ?? "/"}`);
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const { port } = server.address() as AddressInfo;
    await run({ url: `http://127.0.0.1:${port}/api/terminal-activity`, requests });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("paseo hooks (deprecated compat no-op)", () => {
  it("exits 0 silently with zero HTTP requests even when legacy hook env vars are set", async () => {
    await withRecordingServer(async ({ url, requests }) => {
      const result = await execFileAsync(process.execPath, [CLI_ENTRY, "hooks", "claude", "Stop"], {
        env: {
          ...process.env,
          PASEO_TERMINAL_ID: "terminal-1",
          PASEO_ACTIVITY_TOKEN: "token-1",
          PASEO_TERMINAL_ACTIVITY_URL: url,
        },
      });
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(requests).toEqual([]);
    });
  });

  it("also exits 0 silently when arguments are omitted", async () => {
    await withRecordingServer(async ({ url, requests }) => {
      const result = await execFileAsync(process.execPath, [CLI_ENTRY, "hooks"], {
        env: {
          ...process.env,
          PASEO_TERMINAL_ID: "terminal-1",
          PASEO_ACTIVITY_TOKEN: "token-1",
          PASEO_TERMINAL_ACTIVITY_URL: url,
        },
      });
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(requests).toEqual([]);
    });
  });
});
