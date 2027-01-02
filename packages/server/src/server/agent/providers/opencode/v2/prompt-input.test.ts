import { describe, expect, test } from "vitest";
import type { AgentSlashCommand } from "../../../agent-sdk-types.js";
import { prepareOpenCodePrompt } from "./prompt-input.js";

const COMMANDS: readonly AgentSlashCommand[] = [
  { name: "compact", description: "Compact", argumentHint: "", kind: "command" },
  { name: "summarize", description: "Summarize", argumentHint: "", kind: "command" },
  { name: "review", description: "Review", argumentHint: "", kind: "command" },
  { name: "nested/docs", description: "Nested command", argumentHint: "", kind: "command" },
  { name: "docs", description: "Docs skill", argumentHint: "", kind: "skill" },
  { name: "grill-with-docs", description: "Grill", argumentHint: "", kind: "skill" },
  { name: "mcp:tool", description: "MCP skill", argumentHint: "", kind: "skill" },
];

describe("prepareOpenCodePrompt", () => {
  test("recognizes compact and summarize without loading commands", async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return COMMANDS;
    };

    expect(await prepareOpenCodePrompt("/compact", load)).toEqual({ kind: "compact" });
    expect(await prepareOpenCodePrompt("  /summarize now ", load)).toEqual({ kind: "compact" });
    expect(loads).toBe(0);
  });

  test("dispatches leading non-skill slash commands with args and attachments", async () => {
    const result = await prepareOpenCodePrompt(
      [
        { type: "text", text: "  /review src/index.ts" },
        { type: "image", mimeType: "image/png", data: "BBBB" },
      ],
      async () => COMMANDS,
    );
    expect(result).toEqual({
      kind: "command",
      name: "review",
      text: "src/index.ts",
      files: [{ uri: "data:image/png;base64,BBBB" }],
    });
  });

  test("skips loading commands when user text has no slash mention candidate", async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return COMMANDS;
    };

    expect(await prepareOpenCodePrompt("Inspect /docs/api.md and a/docs/b", load)).toEqual({
      kind: "prompt",
      text: "Inspect /docs/api.md and a/docs/b",
      files: [],
    });
    expect(loads).toBe(0);
  });

  test("rewrites standalone single and multiple skills to fallback prose", async () => {
    expect(await prepareOpenCodePrompt("  /grill-with-docs  ", async () => COMMANDS)).toEqual({
      kind: "prompt",
      text: "Use the grill-with-docs skill.",
      files: [],
      skills: [{ id: "grill-with-docs" }],
    });

    expect(
      await prepareOpenCodePrompt(
        "/grill-with-docs /mcp:tool /grill-with-docs",
        async () => COMMANDS,
      ),
    ).toEqual({
      kind: "prompt",
      text: "Use the grill-with-docs, mcp:tool skills.",
      files: [],
      skills: [{ id: "grill-with-docs" }, { id: "mcp:tool" }],
    });
  });

  test("preserves punctuation boundaries and rejects path or word continuations", async () => {
    const result = await prepareOpenCodePrompt(
      "Use /docs, /mcp:tool. Keep /docs/api.md, /docs.ts, foo/docs, and /unknown.",
      async () => COMMANDS,
    );
    expect(result).toEqual({
      kind: "prompt",
      text: "Use @docs, @mcp:tool. Keep /docs/api.md, /docs.ts, foo/docs, and /unknown.",
      files: [],
      skills: [
        { id: "docs", mention: { start: 4, end: 9, text: "@docs" } },
        { id: "mcp:tool", mention: { start: 11, end: 20, text: "@mcp:tool" } },
      ],
    });
  });

  test("keeps fallback text alongside preceding chat_history attachment", async () => {
    const result = await prepareOpenCodePrompt(
      [
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          text: "History with /docs",
        },
        { type: "text", text: "/grill-with-docs " },
      ],
      async () => COMMANDS,
    );
    expect(result).toEqual({
      kind: "prompt",
      text: "History with /docs\nUse the grill-with-docs skill.",
      files: [],
      skills: [{ id: "grill-with-docs" }],
    });
  });

  test("resolves skill mentions inside leading command arguments", async () => {
    const result = await prepareOpenCodePrompt("/review src/index.ts /docs", async () => COMMANDS);
    expect(result).toEqual({
      kind: "command",
      name: "review",
      text: "src/index.ts @docs",
      files: [],
      skills: [{ id: "docs", mention: { start: 13, end: 18, text: "@docs" } }],
    });

    const skillOnlyArg = await prepareOpenCodePrompt("/review /docs", async () => COMMANDS);
    expect(skillOnlyArg).toEqual({
      kind: "command",
      name: "review",
      text: "@docs",
      files: [],
      skills: [{ id: "docs", mention: { start: 0, end: 5, text: "@docs" } }],
    });
  });

  test("preserves literal paths inside fenced code blocks and inline code spans", async () => {
    let loads = 0;
    const load = async () => {
      loads += 1;
      return COMMANDS;
    };

    const fencedOnly = "Explain this command:\n```sh\nls /docs\n```";
    expect(await prepareOpenCodePrompt(fencedOnly, load)).toEqual({
      kind: "prompt",
      text: fencedOnly,
      files: [],
    });
    expect(loads).toBe(0);

    const inlineCodeOnly = "Run `ls /docs` or `ls`/docs";
    expect(await prepareOpenCodePrompt(inlineCodeOnly, load)).toEqual({
      kind: "prompt",
      text: inlineCodeOnly,
      files: [],
    });
    expect(loads).toBe(0);

    const mixed = "Explain `ls /docs` and:\n```sh\nls /docs\n```\nThen use /docs.";
    const mixedResult = await prepareOpenCodePrompt(mixed, load);
    expect(mixedResult).toEqual({
      kind: "prompt",
      text: "Explain `ls /docs` and:\n```sh\nls /docs\n```\nThen use @docs.",
      files: [],
      skills: [{ id: "docs", mention: { start: 52, end: 57, text: "@docs" } }],
    });
  });

  test("dispatches slash-separated subdirectory commands while keeping unmatched leading paths literal", async () => {
    expect(await prepareOpenCodePrompt("/nested/docs details /docs", async () => COMMANDS)).toEqual(
      {
        kind: "command",
        name: "nested/docs",
        text: "details @docs",
        files: [],
        skills: [{ id: "docs", mention: { start: 8, end: 13, text: "@docs" } }],
      },
    );

    expect(await prepareOpenCodePrompt("/docs/api.md", async () => COMMANDS)).toEqual({
      kind: "prompt",
      text: "/docs/api.md",
      files: [],
    });
  });

  test("preserves the regular prompt path when chat history precedes /compact or a provider command", async () => {
    const compactResult = await prepareOpenCodePrompt(
      [
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          text: "Previous conversation transcript",
        },
        { type: "text", text: "/compact" },
      ],
      async () => COMMANDS,
    );
    expect(compactResult).toEqual({
      kind: "prompt",
      text: "Previous conversation transcript\n/compact",
      files: [],
    });

    const commandResult = await prepareOpenCodePrompt(
      [
        {
          type: "text",
          mimeType: "text/plain",
          contextKind: "chat_history",
          text: "Earlier conversation about README.md",
        },
        { type: "text", text: "/review src/index.ts /docs" },
      ],
      async () => COMMANDS,
    );
    expect(commandResult).toEqual({
      kind: "prompt",
      text: "Earlier conversation about README.md\n/review src/index.ts @docs",
      files: [],
      skills: [{ id: "docs", mention: { start: 58, end: 63, text: "@docs" } }],
    });
  });

  test("preserves /compact, slash commands, and /skill rewriting alongside daemon image_paths blocks", async () => {
    const imagePaths = {
      type: "text" as const,
      mimeType: "text/plain" as const,
      contextKind: "image_paths" as const,
      text: "<paseo-image-paths>\nOriginal image paths (in order):\n1. /uploads/docs/photo.png\n</paseo-image-paths>",
    };
    const image = { type: "image" as const, mimeType: "image/png", data: "BBBB" };

    expect(
      await prepareOpenCodePrompt(
        [{ type: "text", text: "/compact" }, image, imagePaths],
        async () => COMMANDS,
      ),
    ).toEqual({
      kind: "compact",
    });

    expect(
      await prepareOpenCodePrompt(
        [{ type: "text", text: "/review src/index.ts" }, image, imagePaths],
        async () => COMMANDS,
      ),
    ).toEqual({
      kind: "command",
      name: "review",
      text: `src/index.ts\n${imagePaths.text}`,
      files: [{ uri: "data:image/png;base64,BBBB" }],
    });

    expect(
      await prepareOpenCodePrompt(
        [{ type: "text", text: "Use /docs on this image" }, image, imagePaths],
        async () => COMMANDS,
      ),
    ).toEqual({
      kind: "prompt",
      text: `Use @docs on this image\n${imagePaths.text}`,
      files: [{ uri: "data:image/png;base64,BBBB" }],
      skills: [{ id: "docs", mention: { start: 4, end: 9, text: "@docs" } }],
    });
  });
});
