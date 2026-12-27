import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from "fs";
import { once } from "node:events";
import { get, type IncomingMessage } from "node:http";
import path from "path";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

function tmpCwd(): string {
  return createTempDirSync("daemon-e2e-");
}

// Linux exposes the real open descriptors without replacing file or HTTP methods.
function openDownloadDescriptors(filePath: string): string[] {
  const realFilePath = realpathSync(filePath);
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === realFilePath;
    } catch (error) {
      // A descriptor can close between listing it and reading its link.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}

async function expectDownloadClosed(filePath: string): Promise<void> {
  await expect.poll(() => openDownloadDescriptors(filePath)).toEqual([]);
}

async function cancelDownloadAfterFirstChunk(url: string): Promise<void> {
  const request = get(url);
  try {
    const [response] = await once(request, "response");
    expect(response.statusCode).toBe(200);
    const [chunk] = await once(response, "data");
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThan(64 * 1024 * 1024);
    const closed = once(response, "close");
    response.destroy();
    request.destroy();
    await closed;
  } finally {
    request.destroy();
  }
}

// Use gpt-5.4-mini with low thinking preset for faster test execution
const CODEX_TEST_MODEL = "gpt-5.4-mini";
const CODEX_TEST_THINKING_OPTION_ID = "low";

describe("daemon E2E", () => {
  let ctx: DaemonTestContext;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  }, 60000);

  describe("daemon state", () => {
    test("blanket-bans daemon secrets for owners while keeping settings, logs, and worktrees readable", async () => {
      const home = ctx.daemon.paseoHome;
      writeFileSync(path.join(home, "hosts.json"), '{"hosts":[]}');
      writeFileSync(path.join(home, "config.json"), '{"daemon":{}}');
      writeFileSync(path.join(home, "daemon.log"), "daemon started\n");
      const worktree = path.join(home, "worktrees", "proj", "feature");
      mkdirSync(worktree, { recursive: true });
      writeFileSync(path.join(worktree, "README.md"), "worktree file");
      const denied = "Access to Paseo daemon state is not allowed";

      // Blanket-banned secrets are refused even for an owner client
      await expect(ctx.client.readFile(home, "local-credential")).rejects.toThrow(denied);
      await expect(
        ctx.client.readFile(path.dirname(home), `${path.basename(home)}/hosts.json`),
      ).rejects.toThrow(denied);
      const deniedToken = await ctx.client.requestDownloadToken(home, "local-credential");
      expect(deniedToken).toMatchObject({ token: null, error: denied });
      const suggestions = await ctx.client.getDirectorySuggestions({
        query: "",
        cwd: home,
        includeFiles: true,
      });
      expect(suggestions.entries).not.toContainEqual(
        expect.objectContaining({ path: "local-credential" }),
      );
      expect(suggestions.entries).not.toContainEqual(
        expect.objectContaining({ path: "hosts.json" }),
      );

      // Owner can read settings/logs and list $PASEO_HOME with secrets hidden
      const configFile = await ctx.client.readFile(home, "config.json");
      expect(new TextDecoder().decode(configFile.bytes)).toBe('{"daemon":{}}');
      const logFile = await ctx.client.readFile(home, "daemon.log");
      expect(new TextDecoder().decode(logFile.bytes)).toBe("daemon started\n");
      const listing = await ctx.client.listDirectory(home, ".");
      const listedNames: string[] = [];
      for (const entry of listing.entries) listedNames.push(entry.name);
      expect(listedNames).toContain("config.json");
      expect(listedNames).toContain("daemon.log");
      expect(listedNames).not.toContain("local-credential");
      expect(listedNames).not.toContain("hosts.json");

      const worktreeFile = await ctx.client.readFile(worktree, "README.md");
      expect(new TextDecoder().decode(worktreeFile.bytes)).toBe("worktree file");
      const token = await ctx.client.requestDownloadToken(worktree, "README.md");
      expect(token.error).toBeNull();
      const download = await fetch(
        `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${token.token}`,
      );
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("worktree file");
    });
  });

  describe("chat video", () => {
    const header = Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex");

    test("reads absolute video paths outside a workspace through bounded binary frames", async () => {
      const file = path.join(tmpCwd(), "Preview 01.MP4");
      const bytes = Buffer.concat([header, Buffer.alloc(2 * 1024 * 1024, 17)]);
      writeFileSync(file, bytes);
      const root = path.parse(file).root;
      const first = await ctx.client.readChatVideo(root, file);
      expect(first.totalSize).toBe(bytes.length);
      expect(first.mimeType).toBe("video/mp4");
      expect(first.bytes.byteLength).toBe(2 * 1024 * 1024);
      const last = await ctx.client.readChatVideo(root, file, {
        offset: first.bytes.byteLength,
        revision: first.revision,
      });
      expect(last.totalSize).toBe(bytes.length);
      expect(last.revision).toBe(first.revision);
      expect(Buffer.concat([first.bytes, last.bytes]).equals(bytes)).toBe(true);
    });

    test("rejects stale, invalid and out-of-bounds requests without splicing files", async () => {
      const cwd = tmpCwd();
      const file = path.join(cwd, "clip.mov");
      writeFileSync(file, header);
      const first = await ctx.client.readChatVideo(cwd, "clip.mov", { length: 8 });
      expect(first.mimeType).toBe("video/quicktime");
      expect(first.bytes).toHaveLength(8);
      await expect(ctx.client.readChatVideo(cwd, "clip.mov", { offset: 8 })).rejects.toThrow(
        /revision/,
      );
      await expect(ctx.client.readChatVideo(cwd, "clip.mov", { length: 0 })).rejects.toThrow(
        /range/,
      );
      await expect(
        ctx.client.readChatVideo(cwd, "clip.mov", {
          offset: header.length,
          revision: first.revision,
        }),
      ).rejects.toThrow(/past the end/);
      writeFileSync(file, Buffer.concat([header, Buffer.of(0)]));
      await expect(
        ctx.client.readChatVideo(cwd, "clip.mov", {
          offset: 8,
          revision: first.revision,
        }),
      ).rejects.toThrow(/changed/);
    });

    test("refuses renamed text, unsupported file types, path escapes and daemon secrets", async () => {
      const cwd = tmpCwd();
      writeFileSync(path.join(cwd, "text.mp4"), "This is a text file.");
      writeFileSync(path.join(cwd, "tool.exe"), header);
      await expect(ctx.client.readChatVideo(cwd, "text.mp4")).rejects.toThrow(/video content/);
      await expect(ctx.client.readChatVideo(cwd, "tool.exe")).rejects.toThrow(/video format/);
      await expect(ctx.client.readChatVideo(cwd, "../other.mp4")).rejects.toThrow(/outside/);
      await expect(
        ctx.client.readChatVideo(ctx.daemon.paseoHome, "hosts.json.mp4"),
      ).rejects.toThrow(/daemon state/);
    });
  });

  describe("file download tokens", () => {
    test("lets a page on a loopback alias of the request's host and port fetch a download", async () => {
      const cwd = tmpCwd();
      writeFileSync(path.join(cwd, "download.bin"), "download bytes");
      // The web UI behind a remapped port (for example Docker -p 8080:6767): the page is at
      // http://127.0.0.1:8080 and the app sends the request to localhost:8080. The WebSocket
      // accepts this origin, so the download must as well.
      const token = await ctx.client.requestDownloadToken(cwd, "download.bin");
      const request = get({
        host: "127.0.0.1",
        port: ctx.daemon.port,
        path: `/api/files/download?token=${token.token}`,
        headers: { Host: "localhost:8080", Origin: "http://127.0.0.1:8080" },
      });
      const [response] = (await once(request, "response")) as [IncomingMessage];
      response.resume();
      expect(response.statusCode).toBe(200);
      expect(response.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:8080");
    });

    test.skipIf(process.platform !== "linux")(
      "releases file descriptors after repeated HTTP download cancellations",
      async () => {
        const directory = tmpCwd();
        const cwd = path.join(directory, "linked-files");
        const targetDir = path.join(directory, "files-target");
        mkdirSync(targetDir);
        symlinkSync(targetDir, cwd, "dir");
        const filePath = path.join(cwd, "large.bin");
        const fileSize = 64 * 1024 * 1024;
        writeFileSync(filePath, Buffer.alloc(fileSize));
        const completedToken = await ctx.client.requestDownloadToken(cwd, "large.bin");
        expect(completedToken.error).toBeNull();
        const completed = await fetch(
          `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${completedToken.token}`,
        );
        expect(completed.status).toBe(200);
        expect((await completed.arrayBuffer()).byteLength).toBe(fileSize);
        await expectDownloadClosed(filePath);

        for (let attempt = 0; attempt < 3; attempt++) {
          const token = await ctx.client.requestDownloadToken(cwd, "large.bin");
          expect(token.error).toBeNull();
          await cancelDownloadAfterFirstChunk(
            `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${token.token}`,
          );
          await expectDownloadClosed(filePath);
        }
      },
    );

    test("downloads ASCII and Unicode filenames through one workspace", async () => {
      const cwd = tmpCwd();
      const agent = await ctx.client.createAgent({
        provider: "codex",
        model: CODEX_TEST_MODEL,
        thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
        cwd,
        title: "Download Token Test Agent",
      });

      expect(agent.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      for (const { fileName, disposition } of [
        { fileName: "download.txt", disposition: 'attachment; filename="download.txt"' },
        {
          fileName: "café.txt",
          disposition: "attachment; filename=\"caf?.txt\"; filename*=UTF-8''caf%C3%A9.txt",
        },
        {
          fileName: "中文报告 (最终版).txt",
          disposition:
            "attachment; filename=\"???? (???).txt\"; filename*=UTF-8''%E4%B8%AD%E6%96%87%E6%8A%A5%E5%91%8A%20%28%E6%9C%80%E7%BB%88%E7%89%88%29.txt",
        },
        {
          fileName: "報告書.md",
          disposition:
            "attachment; filename=\"???.md\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8.md",
        },
        {
          fileName: "보고서.txt",
          disposition:
            "attachment; filename=\"???.txt\"; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.txt",
        },
        {
          fileName: "report-📄.txt",
          disposition:
            "attachment; filename=\"report-??.txt\"; filename*=UTF-8''report-%F0%9F%93%84.txt",
        },
      ]) {
        const filePath = path.join(cwd, fileName);
        const fileContents = `download test payload: ${fileName}`;
        writeFileSync(filePath, fileContents, "utf-8");

        const tokenResponse = await ctx.client.requestDownloadToken(cwd, fileName);

        expect(tokenResponse.error).toBeNull();
        expect(tokenResponse.token).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        expect(tokenResponse.fileName).toBe(fileName);

        const response = await fetch(
          `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${tokenResponse.token}`,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(tokenResponse.mimeType);
        expect(response.headers.get("content-disposition")).toBe(disposition);

        const body = await response.text();
        expect(body).toBe(fileContents);
      }
    }, 60000);

    test("rejects invalid token", async () => {
      const response = await fetch(
        `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=invalid-token`,
      );

      expect(response.status).toBe(403);
    }, 30000);

    test("rejects expired token", async () => {
      await ctx.cleanup();
      ctx = await createDaemonTestContext({ downloadTokenTtlMs: 50 });

      const cwd = tmpCwd();
      const filePath = path.join(cwd, "expired.txt");
      writeFileSync(filePath, "expired", "utf-8");

      await ctx.client.createAgent({
        provider: "codex",
        model: CODEX_TEST_MODEL,
        thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
        cwd,
        title: "Expired Token Test Agent",
      });

      const tokenResponse = await ctx.client.requestDownloadToken(cwd, "expired.txt");

      expect(tokenResponse.error).toBeNull();
      expect(tokenResponse.token).toBeTruthy();

      await new Promise((resolve) => setTimeout(resolve, 150));

      const response = await fetch(
        `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${tokenResponse.token}`,
      );

      expect(response.status).toBe(403);
    }, 60000);

    test("rejects paths outside the workspace cwd", async () => {
      const cwd = tmpCwd();
      await ctx.client.createAgent({
        provider: "codex",
        model: CODEX_TEST_MODEL,
        thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
        cwd,
        title: "Outside Path Token Test Agent",
      });

      const tokenResponse = await ctx.client.requestDownloadToken(cwd, "../outside.txt");

      expect(tokenResponse.token).toBeNull();
      expect(tokenResponse.error).toBeTruthy();
    }, 60000);
  });
});
