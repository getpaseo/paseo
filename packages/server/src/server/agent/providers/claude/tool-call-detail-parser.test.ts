import { describe, expect, test } from "vitest";

import {
  ToolEditInputSchema,
  ToolEditOutputSchema,
  ToolGlobOutputSchema,
  ToolGrepOutputSchema,
  ToolReadInputSchema,
  ToolReadOutputSchema,
  ToolReadOutputWithPathSchema,
  ToolSearchInputSchema,
  ToolShellInputSchema,
  ToolShellOutputSchema,
  ToolWebFetchInputSchema,
  ToolWebFetchOutputSchema,
  ToolWebSearchOutputSchema,
  ToolWriteInputSchema,
  ToolWriteOutputSchema,
  parseToolEditInput,
  parseToolEditOutput,
  parseToolGlobOutput,
  parseToolGrepOutput,
  parseToolReadInput,
  parseToolReadOutput,
  parseToolReadOutputWithPath,
  parseToolSearchInput,
  parseToolShellInput,
  parseToolShellOutput,
  parseToolWebFetchInput,
  parseToolWebFetchOutput,
  parseToolWebSearchOutput,
  parseToolWriteInput,
  parseToolWriteOutput,
} from "../tool-call-detail-primitives.js";
import { deriveClaudeToolDetail } from "./tool-call-detail-parser.js";

function deriveRecordingInputReads({
  name,
  input,
  output,
}: {
  name: string;
  input: object;
  output: unknown;
}): string[] {
  const reads: string[] = [];
  const recorded = new Proxy(input, {
    get(target, key, receiver) {
      reads.push(String(key));
      return Reflect.get(target, key, receiver);
    },
  });
  deriveClaudeToolDetail({ name, input: recorded, output, toolUseResult: undefined });
  return reads;
}

describe("deriveClaudeToolDetail", () => {
  test("falls back to an unknown detail for a tool no branch handles", () => {
    expect(
      deriveClaudeToolDetail({
        name: "mcp__docs__search",
        input: { query: "zod" },
        output: { hits: 3 },
        toolUseResult: undefined,
      }),
    ).toEqual({ type: "unknown", input: { query: "zod" }, output: { hits: 3 } });
  });

  // Reloading a long session derives a detail for every tool call in the transcript. A tool no
  // branch handles must not run any branch: trying each in turn made it 40 to 100 times as slow as a
  // shell call. A branch that runs reads the input, so the reads show whether one did.
  test.each([
    ["with a result", { hits: 3 }],
    ["still awaiting its result", null],
  ])("tries no known tool's schema on an MCP tool %s", (_label, output) => {
    expect(
      deriveRecordingInputReads({ name: "mcp__docs__search", input: { query: "zod" }, output }),
    ).toEqual([]);
  });

  test("reads the input of a tool a branch handles", () => {
    expect(
      deriveRecordingInputReads({ name: "Bash", input: { command: "ls" }, output: null }),
    ).toContain("command");
  });

  test("returns unknown for empty tool name", () => {
    expect(
      deriveClaudeToolDetail({
        name: "",
        input: { command: "ls" },
        output: null,
        toolUseResult: undefined,
      }),
    ).toEqual({ type: "unknown", input: { command: "ls" }, output: null });
  });

  describe("partial streaming input: {} with null output keeps canonical awaiting detail", () => {
    test.each([
      ["Bash", { type: "shell", command: "" }],
      ["bash", { type: "shell", command: "" }],
      ["shell", { type: "shell", command: "" }],
      ["exec_command", { type: "shell", command: "" }],
      ["Read", { type: "read", filePath: "" }],
      ["read", { type: "read", filePath: "" }],
      ["read_file", { type: "read", filePath: "" }],
      ["view_file", { type: "read", filePath: "" }],
      ["Write", { type: "write", filePath: "" }],
      ["write", { type: "write", filePath: "" }],
      ["write_file", { type: "write", filePath: "" }],
      ["create_file", { type: "write", filePath: "" }],
      ["Edit", { type: "edit", filePath: "" }],
      ["MultiEdit", { type: "edit", filePath: "" }],
      ["multi_edit", { type: "edit", filePath: "" }],
      ["edit", { type: "edit", filePath: "" }],
      ["apply_patch", { type: "edit", filePath: "" }],
      ["apply_diff", { type: "edit", filePath: "" }],
      ["str_replace_editor", { type: "edit", filePath: "" }],
      ["WebSearch", { type: "search", query: "", toolName: "web_search" }],
      ["web_search", { type: "search", query: "", toolName: "web_search" }],
      ["search", { type: "search", query: "", toolName: "search" }],
      ["Grep", { type: "search", query: "", toolName: "grep" }],
      ["grep", { type: "search", query: "", toolName: "grep" }],
      ["Glob", { type: "search", query: "", toolName: "glob" }],
      ["glob", { type: "search", query: "", toolName: "glob" }],
      ["WebFetch", { type: "fetch", url: "" }],
      ["web_fetch", { type: "fetch", url: "" }],
      ["WebFetchTool", { type: "fetch", url: "" }],
      ["web_fetch_tool", { type: "fetch", url: "" }],
      ["webfetch", { type: "fetch", url: "" }],
    ])("%s with input: {} returns awaiting detail", (name, expected) => {
      expect(
        deriveClaudeToolDetail({ name, input: {}, output: null, toolUseResult: undefined }),
      ).toEqual(expected);
      expect(
        deriveClaudeToolDetail({ name, input: null, output: undefined, toolUseResult: undefined }),
      ).toEqual(expected);
    });

    test.each(["Skill", "speak"])("%s with input: {} falls back to unknown", (name) => {
      expect(
        deriveClaudeToolDetail({ name, input: {}, output: null, toolUseResult: undefined }),
      ).toEqual({ type: "unknown", input: {}, output: null });
    });
  });

  describe("complete tool details across all branch families", () => {
    test.each(["Bash", "bash", "shell", "exec_command"])("parses shell tool %s", (name) => {
      expect(
        deriveClaudeToolDetail({
          name,
          input: { command: ["git", "status", "  -s  "], directory: "/repo" },
          output: { stdout: "ignored", output: "M file.ts", metadata: { exit_code: 0 } },
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "shell",
        command: "git status -s",
        cwd: "/repo",
        output: "M file.ts",
        exitCode: 0,
      });
    });

    test.each(["Read", "read", "read_file", "view_file"])("parses read tool %s", (name) => {
      expect(
        deriveClaudeToolDetail({
          name,
          input: { file_path: "/repo/a.ts", offset: 5, limit: 20 },
          output: "5\tconst x = 1;\n6\tconst y = 2;",
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "read",
        filePath: "/repo/a.ts",
        content: "const x = 1;\nconst y = 2;",
        offset: 5,
        limit: 20,
      });
    });

    test("Read tolerates invalid non-null output and falls back to awaiting when input is null", () => {
      expect(
        deriveClaudeToolDetail({
          name: "Read",
          input: { file_path: "/repo/a.ts" },
          output: 123,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "read", filePath: "/repo/a.ts" });

      expect(
        deriveClaudeToolDetail({
          name: "Read",
          input: null,
          output: 123,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "read", filePath: "" });

      expect(
        deriveClaudeToolDetail({
          name: "Read",
          input: {},
          output: 123,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "unknown", input: {}, output: 123 });
    });

    test.each(["Write", "write", "write_file", "create_file"])("parses write tool %s", (name) => {
      expect(
        deriveClaudeToolDetail({
          name,
          input: { file_path: "/repo/new.ts", content: "export const ok = true;\n" },
          output: "File created successfully",
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "write",
        filePath: "/repo/new.ts",
        content: "export const ok = true;\n",
      });
    });

    test.each([
      "Edit",
      "MultiEdit",
      "multi_edit",
      "edit",
      "apply_patch",
      "apply_diff",
      "str_replace_editor",
    ])("parses edit tool %s", (name) => {
      expect(
        deriveClaudeToolDetail({
          name,
          input: { file_path: "/repo/a.ts", old_string: "old", new_string: "new" },
          output: { files: [{ path: "/repo/a.ts", unifiedDiff: "@@ -1 +1 @@\n-old\n+new" }] },
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "edit",
        filePath: "/repo/a.ts",
        oldString: "old",
        newString: "new",
        unifiedDiff: "@@ -1 +1 @@\n-old\n+new",
      });
    });

    test.each(["Grep", "grep"])(
      "parses grep tool %s with structured and string-wrapped output",
      (name) => {
        expect(
          deriveClaudeToolDetail({
            name,
            input: { pattern: "TODO" },
            output: {
              mode: "files_with_matches",
              numFiles: 2,
              filenames: ["a.ts", "b.ts"],
              numMatches: 5,
            },
            toolUseResult: undefined,
          }),
        ).toEqual({
          type: "search",
          query: "TODO",
          toolName: "grep",
          filePaths: ["a.ts", "b.ts"],
          numFiles: 2,
          numMatches: 5,
          mode: "files_with_matches",
        });

        expect(
          deriveClaudeToolDetail({
            name,
            input: { pattern: "TODO" },
            output: { output: "a.ts:1:TODO" },
            toolUseResult: undefined,
          }),
        ).toEqual({
          type: "search",
          query: "TODO",
          toolName: "grep",
          content: "a.ts:1:TODO",
          numFiles: 0,
        });
      },
    );

    test.each(["Glob", "glob"])("parses glob tool %s", (name) => {
      expect(
        deriveClaudeToolDetail({
          name,
          input: { pattern: "**/*.ts" },
          output: {
            durationMs: 12.5,
            numFiles: 1,
            filenames: ["src/index.ts"],
            truncated: false,
          },
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "search",
        query: "**/*.ts",
        toolName: "glob",
        filePaths: ["src/index.ts"],
        numFiles: 1,
        durationMs: 12.5,
        truncated: false,
      });
    });

    test.each(["WebSearch", "web_search"])("parses web search tool %s", (name) => {
      expect(
        deriveClaudeToolDetail({
          name,
          input: { query: "vitest benchmarks" },
          output: {
            query: "vitest benchmarks",
            durationSeconds: 1.4,
            results: [
              {
                tool_use_id: "tu_1",
                content: [{ title: "Vitest", url: "https://vitest.dev", snippet: "fast" }],
              },
              "Summary note",
            ],
          },
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "search",
        query: "vitest benchmarks",
        toolName: "web_search",
        webResults: [{ title: "Vitest", url: "https://vitest.dev", snippet: "fast" }],
        annotations: ["Summary note"],
        durationSeconds: 1.4,
      });
    });

    test("parses search tool and handles null input with non-null output", () => {
      expect(
        deriveClaudeToolDetail({
          name: "search",
          input: { q: "needle" },
          output: { arbitrary: true },
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "search", query: "needle", toolName: "search" });

      expect(
        deriveClaudeToolDetail({
          name: "search",
          input: null,
          output: { arbitrary: true },
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "search", query: "", toolName: "search" });
    });

    test.each(["WebFetch", "web_fetch", "WebFetchTool", "web_fetch_tool", "webfetch"])(
      "parses web fetch tool %s",
      (name) => {
        expect(
          deriveClaudeToolDetail({
            name,
            input: { url: "https://example.com", prompt: "Summarize" },
            output: {
              bytes: 1024,
              code: 200,
              codeText: "OK",
              result: "Example summary",
              durationMs: 150,
              url: "https://example.com",
            },
            toolUseResult: undefined,
          }),
        ).toEqual({
          type: "fetch",
          url: "https://example.com",
          prompt: "Summarize",
          result: "Example summary",
          code: 200,
          codeText: "OK",
          bytes: 1024,
          durationMs: 150,
        });
      },
    );

    test("parses Skill with string output, object output, null output, and invalid output", () => {
      expect(
        deriveClaudeToolDetail({
          name: "Skill",
          input: { skill: "deploy" },
          output: "Deployed!",
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "plain_text",
        label: "deploy",
        icon: "sparkles",
        text: "Deployed!",
      });

      expect(
        deriveClaudeToolDetail({
          name: "Skill",
          input: { skill: "deploy" },
          output: { output: "Done" },
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "plain_text",
        label: "deploy",
        icon: "sparkles",
        text: "Done",
      });

      expect(
        deriveClaudeToolDetail({
          name: "Skill",
          input: { skill: "deploy" },
          output: 42,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "unknown", input: { skill: "deploy" }, output: 42 });
    });

    test("parses speak with string, object, and whitespace-only inputs", () => {
      expect(
        deriveClaudeToolDetail({
          name: "speak",
          input: "  Hello world  ",
          output: { ok: true },
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "unknown", input: "Hello world", output: null });

      expect(
        deriveClaudeToolDetail({
          name: "speak",
          input: { text: " Hi " },
          output: null,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "unknown", input: "Hi", output: null });

      expect(
        deriveClaudeToolDetail({
          name: "speak",
          input: { text: "   " },
          output: null,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "unknown", input: { text: "   " }, output: null });
    });

    test("parses AskUserQuestion from toolUseResult and falls back when invalid", () => {
      expect(
        deriveClaudeToolDetail({
          name: "AskUserQuestion",
          input: { questions: [] },
          output: null,
          toolUseResult: {
            questions: [{ question: "Proceed?" }, { question: "Env?" }],
            answers: { "Proceed?": "Yes", "Env?": "prod" },
          },
        }),
      ).toEqual({
        type: "plain_text",
        label: "Proceed?",
        text: "Proceed?\nYes\n\nEnv?\nprod",
      });

      expect(
        deriveClaudeToolDetail({
          name: "AskUserQuestion",
          input: { questions: [] },
          output: null,
          toolUseResult: { questions: [{ question: "" }], answers: {} },
        }),
      ).toEqual({ type: "unknown", input: { questions: [] }, output: null });
    });

    test("falls back to unknown on malformed inputs or outputs when output is non-null", () => {
      expect(
        deriveClaudeToolDetail({
          name: "Bash",
          input: { command: "ls" },
          output: 123,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "unknown", input: { command: "ls" }, output: 123 });

      expect(
        deriveClaudeToolDetail({
          name: "Bash",
          input: { command: "" },
          output: null,
          toolUseResult: undefined,
        }),
      ).toEqual({ type: "shell", command: "" });

      expect(
        deriveClaudeToolDetail({
          name: "WebFetch",
          input: { url: "https://example.com" },
          output: { bytes: -1, code: 200, codeText: "OK", result: "", durationMs: 1, url: "u" },
          toolUseResult: undefined,
        }),
      ).toEqual({
        type: "unknown",
        input: { url: "https://example.com" },
        output: { bytes: -1, code: 200, codeText: "OK", result: "", durationMs: 1, url: "u" },
      });
    });
  });

  describe("structural primitive parsers match Zod schemas exactly", () => {
    const cases: Array<{
      label: string;
      schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
      parse: (v: unknown) => unknown;
      samples: unknown[];
    }> = [
      {
        label: "ToolShellInput",
        schema: ToolShellInputSchema,
        parse: parseToolShellInput,
        samples: [
          {},
          null,
          "ls",
          { command: "ls -la", cwd: "/tmp" },
          { cmd: ["npm", " ", "test"], directory: "/repo" },
          { command: 123, cmd: "ls" },
          { command: "ls", cwd: 123 },
          { command: ["ok", 42] },
          { command: "" },
        ],
      },
      {
        label: "ToolShellOutput",
        schema: ToolShellOutputSchema,
        parse: parseToolShellOutput,
        samples: [
          "plain output",
          "",
          null,
          42,
          {},
          { output: "hi", exitCode: 0 },
          { exitCode: null, exit_code: 2, result: { command: "ls", text: "a\nb" } },
          { metadata: { exit_code: Number.POSITIVE_INFINITY } },
          { structuredContent: { content: "x" } },
          { structured_content: { output: 123 } },
        ],
      },
      {
        label: "ToolReadInput",
        schema: ToolReadInputSchema,
        parse: parseToolReadInput,
        samples: [
          {},
          null,
          { path: "/a.ts" },
          { file_path: "/b.ts", offset: 1, limit: 10 },
          { filePath: "/c.ts", offset: Number.NaN },
          { path: 123, file_path: "/d.ts" },
        ],
      },
      {
        label: "ToolReadOutput",
        schema: ToolReadOutputSchema,
        parse: parseToolReadOutput,
        samples: [
          "raw text",
          "<path>a.ts</path><content>\n&lt;hi&gt;\n</content>",
          { text: "from text", content: "from content" },
          { text: 123, content: "from content" },
          [{ text: "a" }, { output: "b" }],
          [{ text: "a" }, { bad: true }],
          { content: [{ text: "nested" }] },
          { data: { output: "via data" } },
          { structuredContent: { text: "via sc" } },
          { structured_content: { content: "via sc_snake" } },
          {},
          123,
        ],
      },
      {
        label: "ToolReadOutputWithPath",
        schema: ToolReadOutputWithPathSchema,
        parse: parseToolReadOutputWithPath,
        samples: [
          { path: "/a.ts" },
          { file_path: "/b.ts", content: "body" },
          { filePath: "/c.ts", content: [{ text: "chunk" }] },
          { path: "/a.ts", content: 123 },
          {},
        ],
      },
      {
        label: "ToolWriteInput",
        schema: ToolWriteInputSchema,
        parse: parseToolWriteInput,
        samples: [
          {},
          { path: "/a.ts", content: "abc" },
          { file_path: "/a.ts", new_content: "def" },
          { filePath: "/a.ts", newContent: "ghi" },
          { path: "/a.ts", content: 123 },
        ],
      },
      {
        label: "ToolWriteOutput",
        schema: ToolWriteOutputSchema,
        parse: parseToolWriteOutput,
        samples: [
          "ok",
          {},
          { path: "/a.ts", content: "abc" },
          { newContent: "def" },
          { content: 123 },
          null,
        ],
      },
      {
        label: "ToolEditInput",
        schema: ToolEditInputSchema,
        parse: parseToolEditInput,
        samples: [
          {},
          { file_path: "/a.ts", old_string: "a", new_string: "b" },
          { path: "/a.ts", old_str: "a", new_str: "b", diff: "@@" },
          { filePath: "/a.ts", patch: 123 },
        ],
      },
      {
        label: "ToolEditOutput",
        schema: ToolEditOutputSchema,
        parse: parseToolEditOutput,
        samples: [
          {},
          { path: "/a.ts", content: "new", diff: "@@" },
          { files: [{ path: "/a.ts", unifiedDiff: "@@" }] },
          { files: [{ path: "/a.ts" }, { bad: true }] },
          { files: [] },
          { unified_diff: "@@" },
          { patch: 123 },
          "str",
        ],
      },
      {
        label: "ToolSearchInput",
        schema: ToolSearchInputSchema,
        parse: parseToolSearchInput,
        samples: [
          {},
          { query: "foo" },
          { q: "bar" },
          { pattern: "baz" },
          { query: 123, pattern: "baz" },
          null,
        ],
      },
      {
        label: "ToolGlobOutput",
        schema: ToolGlobOutputSchema,
        parse: parseToolGlobOutput,
        samples: [
          { durationMs: 1, numFiles: 0, filenames: [], truncated: false },
          { durationMs: Number.NaN, numFiles: 0, filenames: [], truncated: false },
          { durationMs: 1, numFiles: -1, filenames: [], truncated: false },
          { durationMs: 1, numFiles: 1.5, filenames: [], truncated: false },
          { durationMs: 1, numFiles: 1, filenames: [1], truncated: false },
        ],
      },
      {
        label: "ToolGrepOutput",
        schema: ToolGrepOutputSchema,
        parse: parseToolGrepOutput,
        samples: [
          { numFiles: 1, filenames: ["a.ts"], mode: "content", content: "x", numMatches: 2 },
          { numFiles: 1, filenames: ["a.ts"], mode: "invalid" },
          { numFiles: 0, filenames: [], appliedLimit: -1 },
          {},
        ],
      },
      {
        label: "ToolWebFetchInput",
        schema: ToolWebFetchInputSchema,
        parse: parseToolWebFetchInput,
        samples: [
          { url: "https://example.com" },
          { url: "https://example.com", prompt: "hi" },
          { url: "https://example.com", prompt: 123 },
          {},
        ],
      },
      {
        label: "ToolWebFetchOutput",
        schema: ToolWebFetchOutputSchema,
        parse: parseToolWebFetchOutput,
        samples: [
          { bytes: 10, code: 200, codeText: "OK", result: "r", durationMs: 5, url: "https://a" },
          { bytes: -1, code: 200, codeText: "OK", result: "r", durationMs: 5, url: "https://a" },
          { bytes: 10, code: 200.5, codeText: "OK", result: "r", durationMs: 5, url: "https://a" },
          {},
        ],
      },
      {
        label: "ToolWebSearchOutput",
        schema: ToolWebSearchOutputSchema,
        parse: parseToolWebSearchOutput,
        samples: [
          {
            query: "q",
            durationSeconds: 0.5,
            results: [{ tool_use_id: "id", content: [{ title: "t", url: "u" }] }, "note"],
          },
          {
            query: "q",
            durationSeconds: 0.5,
            results: [{ tool_use_id: "id", content: [{ title: "t", url: 123 }] }],
          },
          { query: "q", durationSeconds: Number.POSITIVE_INFINITY, results: [] },
          {},
        ],
      },
    ];

    test.each(cases)(
      "$label matches Zod safeParse across all samples",
      ({ schema, parse, samples }) => {
        for (const sample of samples) {
          const zodResult = schema.safeParse(sample);
          const fastResult = parse(sample);
          if (!zodResult.success) {
            expect(fastResult).toBeUndefined();
          } else {
            expect(fastResult).toEqual(zodResult.data);
          }
        }
      },
    );
  });
});
