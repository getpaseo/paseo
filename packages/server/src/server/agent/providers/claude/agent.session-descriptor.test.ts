import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { parseClaudeSessionDescriptor, readLastClaudeCustomTitle } from "./agent.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await createTempDir("paseo-claude-sess-desc-");
  try {
    return await fn(dir);
  } finally {
    await removeTempDir(dir);
  }
}

describe("parseClaudeSessionDescriptor and readLastClaudeCustomTitle", () => {
  test("handles multi-chunk boundary splits across needles and JSON whitespace", async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, "non-uuid-session.jsonl");
      const lines = [
        '{"type" : "progress" , "cwd" : "/repo/app" , "data" : "init"}',
        '{"type":"assistant","message":{"content":[{"type":"text","text":"ignoring assistant output"}]}}',
        '{"type" : "user" , "sessionId" : "sess-boundary-1" , "message":{"content":"First prompt"}}',
        '{"type":"ai-title","aiTitle":"Generated Title"}',
        '{"type" : "custom-title" , "customTitle" : "Renamed Title"}',
        '{"type":"user","message":{"content":"Final prompt"}}',
      ];
      await fs.writeFile(filePath, lines.join("\n"));

      const mtime = new Date("2026-01-15T12:00:00.000Z");
      const expected = {
        providerHandleId: "sess-boundary-1",
        cwd: "/repo/app",
        title: "Renamed Title",
        firstPromptPreview: "First prompt",
        lastPromptPreview: "Final prompt",
        lastActivityAt: mtime,
      };

      for (const chunkSize of [5, 7, 13, 19, 64, 64 * 1024]) {
        const descriptor = await parseClaudeSessionDescriptor(
          filePath,
          mtime,
          new AbortController().signal,
          chunkSize,
        );
        expect(descriptor, `parseClaudeSessionDescriptor chunkSize=${chunkSize}`).toEqual(expected);

        const title = await readLastClaudeCustomTitle(filePath, chunkSize);
        expect(title, `readLastClaudeCustomTitle chunkSize=${chunkSize}`).toBe("Renamed Title");
      }
    });
  });

  test("skips large assistant/tool/base64-image lines across 64KB chunk boundaries", async () => {
    await withTempDir(async (dir) => {
      const sessionId = "12345678-1234-4234-8234-123456789abc";
      const filePath = path.join(dir, `${sessionId}.jsonl`);
      const largeBase64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=".repeat(4000); // ~144KB
      const lines = [
        JSON.stringify({
          type: "user",
          sessionId,
          cwd: "/repo/large",
          message: { content: "Start large session" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "t1", name: "Bash", input: { command: "x".repeat(80_000) } },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: largeBase64 },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "custom-title",
          customTitle: "After Large Payloads",
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "y".repeat(200_000) }],
          },
        }),
        JSON.stringify({
          type: "user",
          message: { content: "Follow-up question" },
        }),
      ];
      await fs.writeFile(filePath, `${lines.join("\n")}\n`);

      const mtime = new Date("2026-02-01T00:00:00.000Z");
      const descriptor = await parseClaudeSessionDescriptor(
        filePath,
        mtime,
        new AbortController().signal,
      );
      expect(descriptor).toEqual({
        providerHandleId: sessionId,
        cwd: "/repo/large",
        title: "After Large Payloads",
        firstPromptPreview: "Start large session",
        lastPromptPreview: "Follow-up question",
        lastActivityAt: mtime,
      });

      expect(await readLastClaudeCustomTitle(filePath)).toBe("After Large Payloads");
    });
  });

  test("readLastClaudeCustomTitle finds custom-title at EOF, middle, and start of file", async () => {
    await withTempDir(async (dir) => {
      const filler = JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "a".repeat(70_000) }] },
      });

      // 1. Custom title at EOF without trailing newline
      const eofFile = path.join(dir, "eof.jsonl");
      await fs.writeFile(
        eofFile,
        [
          JSON.stringify({ type: "custom-title", customTitle: "Earlier Title" }),
          filler,
          JSON.stringify({ type: "custom-title", customTitle: "EOF Title" }),
        ].join("\n"),
      );
      expect(await readLastClaudeCustomTitle(eofFile)).toBe("EOF Title");

      // 2. Custom title in middle followed by large assistant lines and false-positive text mention
      const middleFile = path.join(dir, "middle.jsonl");
      await fs.writeFile(
        middleFile,
        [
          filler,
          JSON.stringify({ type: "custom-title", customTitle: "Middle Title" }),
          JSON.stringify({
            type: "custom-title",
            isSidechain: true,
            customTitle: "Sidechain Ignored",
          }),
          JSON.stringify({
            type: "assistant",
            message: { content: 'Mentions "custom-title" in prose only' },
          }),
          filler,
          filler,
        ].join("\n") + "\n",
      );
      expect(await readLastClaudeCustomTitle(middleFile)).toBe("Middle Title");

      // 3. Custom title on line 1 (no preceding newline) followed by large chunks
      const firstLineFile = path.join(dir, "first.jsonl");
      await fs.writeFile(
        firstLineFile,
        [
          JSON.stringify({ type: "custom-title", customTitle: "First Line Title" }),
          filler,
          filler,
        ].join("\n"),
      );
      expect(await readLastClaudeCustomTitle(firstLineFile)).toBe("First Line Title");

      // 4. Empty file and file with no custom-title
      const emptyFile = path.join(dir, "empty.jsonl");
      await fs.writeFile(emptyFile, "");
      expect(await readLastClaudeCustomTitle(emptyFile)).toBeNull();

      const noTitleFile = path.join(dir, "no-title.jsonl");
      await fs.writeFile(noTitleFile, `${filler}\n${filler}\n`);
      expect(await readLastClaudeCustomTitle(noTitleFile)).toBeNull();
    });
  });

  test("preserves non-ASCII UTF-8 titles and prompts split across chunk boundaries", async () => {
    await withTempDir(async (dir) => {
      const sessionId = "abcdef12-1234-4567-89ab-abcdef123456";
      const filePath = path.join(dir, `${sessionId}.jsonl`);
      const utf8Title = "🚀 日本語セッション — café résumé 🎯";
      const utf8Prompt = "修正してください: データベース接続エラー 🔧";
      const content = [
        JSON.stringify({
          type: "user",
          sessionId,
          cwd: "/repo/utf8",
          message: { content: utf8Prompt },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: "x".repeat(200) },
        }),
        JSON.stringify({
          type: "custom-title",
          customTitle: utf8Title,
        }),
      ].join("\n");
      const rawBytes = Buffer.from(content, "utf8");
      await fs.writeFile(filePath, rawBytes);

      const mtime = new Date("2026-03-01T00:00:00.000Z");
      // Test small prime chunk sizes so multi-byte UTF-8 characters (3- and 4-byte) are cut mid-codepoint.
      for (const chunkSize of [3, 5, 11, 17, 31, 64]) {
        const descriptor = await parseClaudeSessionDescriptor(
          filePath,
          mtime,
          new AbortController().signal,
          chunkSize,
        );
        expect(descriptor, `descriptor UTF-8 chunkSize=${chunkSize}`).toEqual({
          providerHandleId: sessionId,
          cwd: "/repo/utf8",
          title: utf8Title,
          firstPromptPreview: utf8Prompt,
          lastPromptPreview: utf8Prompt,
          lastActivityAt: mtime,
        });

        const title = await readLastClaudeCustomTitle(filePath, chunkSize);
        expect(title, `custom-title UTF-8 chunkSize=${chunkSize}`).toBe(utf8Title);
      }
    });
  });
});
