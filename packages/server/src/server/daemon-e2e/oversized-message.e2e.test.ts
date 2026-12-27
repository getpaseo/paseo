import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createTempDirSync, removeTempDir } from "../../test-utils/temp-dir.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

let ctx: DaemonTestContext;
let cwd: string;

beforeEach(async () => {
  ctx = await createDaemonTestContext();
  cwd = createTempDirSync("daemon-e2e-", { cleanup: "manual" });
});

afterEach(async () => {
  await ctx.cleanup();
  await removeTempDir(cwd);
}, 60000);

describe("a message larger than the daemon accepts", () => {
  const oversizedImage = { data: "A".repeat(101 * 1024 * 1024), mimeType: "image/png" };

  test("fails the creation and keeps the connection up", async () => {
    const statuses: string[] = [];
    const unsubscribe = ctx.client.subscribeConnectionStatus((state) => {
      statuses.push(state.status);
    });

    await expect(
      ctx.client.createAgent({
        provider: "claude",
        cwd,
        title: "Oversized first message",
        initialPrompt: "Describe these screens.",
        images: [oversizedImage],
      }),
    ).rejects.toThrow(/too large/);
    unsubscribe();

    expect(statuses).toEqual(["connected"]);
    expect((await ctx.client.fetchAgents()).entries).toEqual([]);
  }, 30000);

  test("fails the send and keeps the connection up", async () => {
    const agent = await ctx.client.createAgent({ provider: "claude", cwd, title: "Agent" });
    const statuses: string[] = [];
    const unsubscribe = ctx.client.subscribeConnectionStatus((state) => {
      statuses.push(state.status);
    });

    await expect(
      ctx.client.sendMessage(agent.id, "Describe these screens.", { images: [oversizedImage] }),
    ).rejects.toThrow(/too large/);
    unsubscribe();

    expect(statuses).toEqual(["connected"]);
  }, 30000);
});

test("a direct client receives progress before a large response completes", async () => {
  execFileSync("git", ["init", "-q"], { cwd });
  const content = `${"Diff line content for transport chunking test.\n".repeat(4_000)}`;
  for (let i = 0; i < 6; i += 1) {
    writeFileSync(path.join(cwd, `large-${i}.txt`), content, "utf8");
  }

  const receivedMessageSizes: number[] = [];
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    clientId: "large-response-wire-progress",
    clientType: "browser",
    webSocketFactory: (url) => {
      const ws = new WebSocket(url);
      ws.addEventListener("message", (event) => {
        receivedMessageSizes.push(
          typeof event.data === "string" ? Buffer.byteLength(event.data) : event.data.byteLength,
        );
      });
      return ws;
    },
  });

  try {
    await client.connect();
    receivedMessageSizes.length = 0;
    const diff = await client.getCheckoutDiff(cwd, { mode: "uncommitted" });
    expect(diff.error).toBeNull();
    expect(diff.files).toHaveLength(6);
    const totalDiffBytes = Buffer.byteLength(JSON.stringify(diff), "utf8");
    expect(totalDiffBytes).toBeGreaterThan(1024 * 1024);
    // The client can only observe liveness when a whole WebSocket message arrives.
    // A single message carrying the entire response hides progress on slow links.
    expect(receivedMessageSizes.length).toBeGreaterThan(1);
    expect(Math.max(...receivedMessageSizes)).toBeLessThanOrEqual(512 * 1024);
  } finally {
    await client.close();
  }
});
