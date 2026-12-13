import { describe, expect, it } from "vitest";

import {
  buildLineDiff,
  parseUnifiedDiff,
  splitIntoWords,
  extractTaskEntriesFromToolCall,
} from "./tool-call-parsers";

describe("tool-call-parsers", () => {
  it("builds line diff for text changes", () => {
    const diff = buildLineDiff("old\nline\n", "new\nline\n");

    expect(diff.some((entry) => entry.type === "remove")).toBe(true);
    expect(diff.some((entry) => entry.type === "add")).toBe(true);
  });

  it("keeps an edit visible in a compact preview of a 6,000-line file", () => {
    const context = "- a\n".repeat(3_000);
    const before = context + context;
    const after = `${context}- b\n${context.slice(4)}`;

    const preview = buildLineDiff(before, after);

    expect(preview).toHaveLength(10);
    expect(preview.slice(4, 6).map((line) => line.type)).toEqual(["remove", "add"]);
    expect(preview.filter((line) => line.type === "remove").map((line) => line.content)).toEqual([
      "-- a",
    ]);
    expect(preview.filter((line) => line.type === "add").map((line) => line.content)).toEqual([
      "+- b",
    ]);
  });

  it("retains edits on both sides of a long unchanged range", () => {
    const context = "- a\n".repeat(5_998);
    const preview = buildLineDiff(`- b\n${context}- d\n`, `- c\n${context}- e\n`);

    expect(preview.filter((line) => line.type === "remove").map((line) => line.content)).toEqual([
      "-- b",
      "-- d",
    ]);
    expect(preview.filter((line) => line.type === "add").map((line) => line.content)).toEqual([
      "+- c",
      "+- e",
    ]);
    expect(preview).toHaveLength(12);
  });

  it("shows a bounded replacement preview when an edit rewrites the file", () => {
    const preview = buildLineDiff("- a\n".repeat(6_000), "- b\n".repeat(6_000));

    expect(preview[0]).toEqual({ type: "remove", content: "-- a" });
    expect(preview).toContainEqual({ type: "add", content: "+- b" });
    expect(preview.at(-1)).toEqual({ type: "header", content: "…" });
    expect(preview).toHaveLength(65);
  });

  it("parses unified diff", () => {
    const parsed = parseUnifiedDiff("@@\n-old\n+new\n");

    expect(parsed.find((entry) => entry.type === "remove")?.content).toBe("-old");
    expect(parsed.find((entry) => entry.type === "add")?.content).toBe("+new");
  });

  it("keeps file headers in multi-file diffs", () => {
    const parsed = parseUnifiedDiff(
      [
        "diff --git a/alpha.txt b/alpha.txt",
        "--- a/alpha.txt",
        "+++ a/alpha.txt",
        "@@ -1 +1 @@",
        "-color = blue",
        "+color = green",
        "diff --git a/beta.txt b/beta.txt",
        "--- a/beta.txt",
        "+++ b/beta.txt",
        "@@ -1 +1 @@",
        "-size = small",
        "+size = large",
      ].join("\n"),
    );

    expect(parsed).toEqual([
      { type: "header", content: "diff --git a/alpha.txt b/alpha.txt" },
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "remove", content: "-color = blue" },
      { type: "add", content: "+color = green" },
      { type: "header", content: "diff --git a/beta.txt b/beta.txt" },
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "remove", content: "-size = small" },
      { type: "add", content: "+size = large" },
    ]);
  });

  describe("splitIntoWords", () => {
    it("handles empty and single-character inputs", () => {
      expect(splitIntoWords("")).toEqual([]);
      expect(splitIntoWords("a")).toEqual(["a"]);
      expect(splitIntoWords("Z")).toEqual(["Z"]);
      expect(splitIntoWords("0")).toEqual(["0"]);
      expect(splitIntoWords("_")).toEqual(["_"]);
      expect(splitIntoWords(" ")).toEqual([" "]);
      expect(splitIntoWords(".")).toEqual(["."]);
    });

    it("groups ASCII word chars and groups consecutive whitespace/punctuation together", () => {
      expect(splitIntoWords("foo_Bar123")).toEqual(["foo_Bar123"]);
      expect(splitIntoWords("  === \t\n ")).toEqual(["  === \t\n "]);
      expect(splitIntoWords("const x = fn(a, b);")).toEqual([
        "const",
        " ",
        "x",
        " = ",
        "fn",
        "(",
        "a",
        ", ",
        "b",
        ");",
      ]);
      expect(splitIntoWords("  leading_and_trailing  ")).toEqual([
        "  ",
        "leading_and_trailing",
        "  ",
      ]);
      expect(splitIntoWords("---alpha+++beta---")).toEqual(["---", "alpha", "+++", "beta", "---"]);
    });

    it("treats non-ASCII and surrogate-pair Unicode characters as non-word like JS /\\w/", () => {
      expect(splitIntoWords("café_1")).toEqual(["caf", "é", "_1"]);
      expect(splitIntoWords("foo🚀bar")).toEqual(["foo", "🚀", "bar"]);
      expect(splitIntoWords("🚀🎉")).toEqual(["🚀🎉"]);
      expect(splitIntoWords("a 🚀 b")).toEqual(["a", " 🚀 ", "b"]);
      expect(splitIntoWords("αβγ123")).toEqual(["αβγ", "123"]);
    });
  });

  describe("extractTaskEntriesFromToolCall", () => {
    it("returns null for common non-task tools and ExitPlanMode", () => {
      const nonTaskTools = [
        "",
        "   ",
        "Read",
        "Write",
        "Edit",
        "Bash",
        "Glob",
        "Grep",
        "shell",
        "LS",
        "Agent",
        "Task",
        "TaskCreate",
        "TaskUpdate",
        "TaskList",
        "TodoRead",
        "WebFetch",
        "WebSearch",
        "ExitPlanMode",
        "exit_plan_mode",
        "mcp__github__list_issues",
        "update_file",
        "upload_artifact",
        "to_do_write",
      ];
      const payload = {
        todos: [{ content: "Task 1", status: "pending" }],
        plan: [{ step: "Step 1", status: "pending" }],
      };

      for (const toolName of nonTaskTools) {
        expect(extractTaskEntriesFromToolCall(toolName, payload)).toBeNull();
      }
    });

    it("extracts TodoWrite task entries across normalized name variants", () => {
      const input = {
        todos: [
          { content: "Task 1", status: "pending" },
          { content: "Task 2", status: "completed" },
        ],
      };

      for (const name of [
        "TodoWrite",
        "todo_write",
        "todowrite",
        "TODO-WRITE",
        "  todo.write  ",
        "Todo   Write",
        "\tTodoWrite\n",
      ]) {
        const tasks = extractTaskEntriesFromToolCall(name, input);
        expect(tasks).toEqual([
          { text: "Task 1", status: "pending", completed: false },
          { text: "Task 2", status: "completed", completed: true },
        ]);
      }
    });

    it("handles TodoWrite activeForm precedence and whitespace-only fallbacks", () => {
      const tasks = extractTaskEntriesFromToolCall("TodoWrite", {
        todos: [
          { content: "Run tests", activeForm: "  Running tests  ", status: "in_progress" },
          { content: "  Trimmed content  ", activeForm: "   ", status: "pending" },
          { content: "   ", status: "pending" },
          { content: "  ", activeForm: "   ", status: "completed" },
        ],
      });

      expect(tasks).toEqual([
        { text: "Running tests", status: "in_progress", completed: false },
        { text: "Trimmed content", status: "pending", completed: false },
        { text: "   ", status: "pending", completed: false },
        { text: "  ", status: "completed", completed: true },
      ]);
    });

    it("validates TodoWrite inputs strictly and rejects partial invalid arrays", () => {
      expect(extractTaskEntriesFromToolCall("TodoWrite", { todos: [] })).toEqual([]);
      expect(extractTaskEntriesFromToolCall("TodoWrite", null)).toBeNull();
      expect(extractTaskEntriesFromToolCall("TodoWrite", "invalid")).toBeNull();
      expect(extractTaskEntriesFromToolCall("TodoWrite", [])).toBeNull();
      expect(extractTaskEntriesFromToolCall("TodoWrite", {})).toBeNull();
      expect(extractTaskEntriesFromToolCall("TodoWrite", { todos: "nope" })).toBeNull();
      expect(extractTaskEntriesFromToolCall("TodoWrite", { todos: [null] })).toBeNull();
      expect(
        extractTaskEntriesFromToolCall("TodoWrite", {
          todos: [{ content: 123, status: "pending" }],
        }),
      ).toBeNull();
      expect(
        extractTaskEntriesFromToolCall("TodoWrite", {
          todos: [{ content: "Task", status: "unknown" }],
        }),
      ).toBeNull();
      expect(
        extractTaskEntriesFromToolCall("TodoWrite", {
          todos: [{ content: "Task", status: "pending", activeForm: null }],
        }),
      ).toBeNull();
      expect(
        extractTaskEntriesFromToolCall("TodoWrite", {
          todos: [
            { content: "Valid", status: "completed" },
            { content: "Broken", status: "invalid" },
          ],
        }),
      ).toBeNull();
    });

    it("extracts update_plan entries across variants, filtering empty steps and catching bad statuses", () => {
      const input = {
        plan: [
          { step: "  First step  ", status: "completed" },
          { step: "   ", status: "in_progress" },
          { step: "Second step", status: "in_progress" },
          { step: "Third step", status: "unknown_status" },
          { step: "Fourth step" },
          { step: "Fifth step", status: null },
        ],
      };

      const expected = [
        { text: "First step", status: "completed", completed: true },
        { text: "Second step", status: "in_progress", completed: false },
        { text: "Third step", status: "pending", completed: false },
        { text: "Fourth step", status: "pending", completed: false },
        { text: "Fifth step", status: "pending", completed: false },
      ];

      for (const name of [
        "update_plan",
        "UPDATE-PLAN",
        "  update.plan  ",
        "Update   Plan",
        "\nupdate_plan\t",
      ]) {
        expect(extractTaskEntriesFromToolCall(name, input)).toEqual(expected);
      }
    });

    it("validates update_plan inputs strictly and rejects partial invalid arrays", () => {
      expect(extractTaskEntriesFromToolCall("update_plan", { plan: [] })).toEqual([]);
      expect(extractTaskEntriesFromToolCall("update_plan", null)).toBeNull();
      expect(extractTaskEntriesFromToolCall("update_plan", [])).toBeNull();
      expect(extractTaskEntriesFromToolCall("update_plan", {})).toBeNull();
      expect(extractTaskEntriesFromToolCall("update_plan", { plan: "nope" })).toBeNull();
      expect(extractTaskEntriesFromToolCall("update_plan", { plan: [null] })).toBeNull();
      expect(
        extractTaskEntriesFromToolCall("update_plan", {
          plan: [
            { step: "Valid step", status: "completed" },
            { step: 42, status: "pending" },
          ],
        }),
      ).toBeNull();
    });
  });
});
