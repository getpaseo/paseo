import { describe, expect, test } from "vitest";

import {
  mapToolDetail,
  parseToolArgs,
  parseToolResult,
  resolveToolCallName,
  toolFailureMessage,
} from "./tool-call-detail.js";
import { mapOmpToolDetail } from "./tool-call-mapper.js";

describe("OMP tool call mapper", () => {
  test("maps OMP bash, read, hashline edit, and write calls", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("bash", { command: "echo hi" }),
        parseToolResult({
          content: [{ type: "text", text: "hi\n\n\nWall time: 0.02 seconds" }],
        }),
      ),
    ).toEqual({
      type: "shell",
      command: "echo hi",
      output: "hi\n\n\nWall time: 0.02 seconds",
      exitCode: null,
    });
    expect(
      mapOmpToolDetail(
        parseToolArgs("read", { path: "fixture.txt" }),
        parseToolResult({
          content: [{ type: "text", text: "[fixture.txt#0063]\n1:alpha\n2:beta\n3:" }],
          details: { displayContent: { text: "alpha\nbeta\n" } },
        }),
      ),
    ).toEqual({
      type: "read",
      filePath: "fixture.txt",
      content: "alpha\nbeta\n",
      offset: undefined,
      limit: undefined,
    });
    expect(
      mapOmpToolDetail(
        parseToolArgs("edit", {
          input: "*** Begin Patch\n[fixture.txt#0063]\nSWAP 2.=2:\n+gamma\n*** End Patch\n",
        }),
        parseToolResult({
          content: [],
          details: {
            path: "fixture.txt",
            oldText: "alpha\nbeta\n",
            newText: "alpha\ngamma\n",
            diff: " 1|alpha\n-2|beta\n+2|gamma",
          },
        }),
      ),
    ).toEqual({
      type: "edit",
      filePath: "fixture.txt",
      oldString: "alpha\nbeta\n",
      newString: "alpha\ngamma\n",
      unifiedDiff: " 1|alpha\n-2|beta\n+2|gamma",
    });
    expect(
      mapOmpToolDetail(
        parseToolArgs("write", { path: "created.txt", content: "hello write" }),
        null,
      ),
    ).toEqual({
      type: "write",
      filePath: "created.txt",
      content: "hello write",
    });
  });

  test("maps task to sub-agent detail and suppresses todo raw cards", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("task", {
          agent: "explore",
          description: "Inspect the target files",
        }),
        null,
      ),
    ).toEqual({
      type: "sub_agent",
      subAgentType: "explore",
      description: "Inspect the target files",
      log: "",
    });
    expect(mapOmpToolDetail(parseToolArgs("todo", { op: "view" }), null)).toBeNull();
  });

  test("takes the child session from the task transcript path", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("task", {
          agent: "explore",
          description: "Inspect the target files",
        }),
        parseToolResult({
          content: [
            {
              type: "text",
              text: "done\ntranscript: /tmp/omp-task-static/Explore.jsonl",
            },
          ],
        }),
      ),
    ).toEqual({
      type: "sub_agent",
      subAgentType: "explore",
      description: "Inspect the target files",
      childSessionId: "/tmp/omp-task-static/Explore.jsonl",
      log: "",
    });
  });

  test("falls back to shared unknown detail for unmapped tools", () => {
    expect(mapOmpToolDetail(parseToolArgs("lsp", { op: "hover" }), null)).toEqual({
      type: "unknown",
      input: { op: "hover" },
      output: null,
    });
  });

  test("uses current OMP task arguments and wait results for readable rows", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("task", {
          name: "Docs",
          agent: "explore",
          task: "Read src/a.ts",
          solutionSpace: "Report findings",
        }),
        null,
      ),
    ).toMatchObject({ type: "sub_agent", subAgentType: "Docs", description: "Read src/a.ts" });
    expect(
      mapOmpToolDetail(
        parseToolArgs("wait", {}),
        parseToolResult({ content: [{ type: "text", text: "Waiting for Docs to finish" }] }),
      ),
    ).toMatchObject({ type: "plain_text", label: "Waiting for Docs to finish" });
  });

  test("names a task from OMP's tasks array while it runs and after it completes", () => {
    const call = parseToolArgs("task", {
      context: "Read a scratch file",
      tasks: [{ name: "ReadNotes", task: "Read src/notes.ts and report its content" }],
      i: "Delegating the read",
    });
    expect(mapOmpToolDetail(call, null)).toMatchObject({
      type: "sub_agent",
      subAgentType: "ReadNotes",
      description: "Delegating the read",
    });
    expect(
      mapOmpToolDetail(
        call,
        parseToolResult({ content: [{ type: "text", text: "Spawned agent `ReadNotes`" }] }),
      ),
    ).toMatchObject({ type: "sub_agent", subAgentType: "ReadNotes" });
  });

  test("uses the first task instruction when OMP omits its short intent", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("task", {
          tasks: [
            {
              name: "WaitThenRead",
              task: "# Target src/notes.ts in the scratch repository.\n# Change\nRun bash sleep 8.",
            },
          ],
        }),
        null,
      ),
    ).toMatchObject({
      type: "sub_agent",
      subAgentType: "WaitThenRead",
      description: "src/notes.ts in the scratch repository.",
    });
  });

  test("skips a standalone target heading in a running task", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("task", {
          tasks: [
            {
              name: "SlowRead",
              task: "# Target\nsrc/notes.ts in the scratch repository.\n# Change\nRead the file.",
            },
          ],
        }),
        null,
      ),
    ).toMatchObject({ description: "src/notes.ts in the scratch repository." });
  });

  test("names a structured subagent yield by its action", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("yield", { data: { content: "done" } }),
        parseToolResult({ content: [{ type: "text", text: "Result submitted." }] }),
      ),
    ).toEqual({
      type: "plain_text",
      label: "Submitted subagent result",
      text: "Result submitted.",
    });
  });

  test("connects a steered background bash call with its wait result", () => {
    const command = "sleep 2; echo finished";
    expect(
      mapOmpToolDetail(
        parseToolArgs("bash", { command }),
        parseToolResult({
          content: [
            {
              type: "text",
              text: "Backgrounded early to handle an incoming message; the command keeps running.\nJob: bg_1",
            },
          ],
        }),
      ),
    ).toMatchObject({ type: "shell", command });
    const resultText =
      "## Completed (1)\n\n### bg_1 [bash] — completed\nLabel: sleep 2; echo finished\nDelivery: not auto-delivered; recovered by this snapshot.\n```\nfinished\n```";
    expect(
      mapOmpToolDetail(
        parseToolArgs("wait", {}),
        parseToolResult({
          content: [{ type: "text", text: resultText }],
          details: {
            op: "wait",
            jobs: [
              {
                id: "bg_1",
                type: "bash",
                status: "completed",
                label: command,
                resultText: "finished",
              },
            ],
          },
        }),
      ),
    ).toEqual({ type: "plain_text", label: `bash completed: ${command}`, text: "finished" });
  });

  test("maps web search and URL reads to search and fetch", () => {
    expect(mapOmpToolDetail(parseToolArgs("web_search", { query: "Paseo" }), null)).toMatchObject({
      type: "search",
      query: "Paseo",
      toolName: "web_search",
    });
    expect(
      mapOmpToolDetail(parseToolArgs("read", { path: "https://example.com/" }), null),
    ).toMatchObject({ type: "fetch", url: "https://example.com/" });
  });

  test("maps web search sources to web results", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("web_search", { query: "react native layout event" }),
        parseToolResult({
          role: "toolResult",
          toolName: "web_search",
          content: [
            {
              type: "text",
              text: "[1] LayoutEvent Object Type · React Native\n    https://reactnative.dev/docs/layoutevent",
            },
          ],
          details: {
            response: {
              provider: "exa",
              sources: [
                {
                  title: "LayoutEvent Object Type · React Native",
                  url: "https://reactnative.dev/docs/layoutevent",
                  author: "N/A",
                },
                { title: "View · React Native", url: "https://reactnative.dev/docs/view" },
                { title: "Duplicate", url: "https://reactnative.dev/docs/view" },
                { url: "https://example.com/untitled" },
                { title: "No link" },
                { url: "not a URL" },
                { url: "file:///tmp/example" },
                "not a source",
              ],
            },
          },
        }),
      ),
    ).toEqual({
      type: "search",
      query: "react native layout event",
      toolName: "web_search",
      content:
        "[1] LayoutEvent Object Type · React Native\n    https://reactnative.dev/docs/layoutevent",
      webResults: [
        {
          title: "LayoutEvent Object Type · React Native",
          url: "https://reactnative.dev/docs/layoutevent",
        },
        { title: "View · React Native", url: "https://reactnative.dev/docs/view" },
        { title: "https://example.com/untitled", url: "https://example.com/untitled" },
      ],
    });
  });

  test("names virtual device calls from their path on failure and while running", () => {
    expect(mapOmpToolDetail(parseToolArgs("read", { path: "xd://ast_grep" }), null)).toMatchObject({
      type: "plain_text",
      label: "ast_grep",
    });
    expect(
      mapOmpToolDetail(parseToolArgs("write", { path: "xd://lsp", content: "{}" }), null),
    ).toMatchObject({ type: "plain_text", label: "lsp" });
  });

  test("renders executed OMP device tools with readable action and output", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("write", { path: "xd://github", content: '{"op":"status"}' }),
        parseToolResult({
          content: [{ type: "text", text: "Working tree clean" }],
          details: {
            xdev: { tool: "github", mode: "execute", args: { op: "status" }, inner: {} },
          },
        }),
      ),
    ).toEqual({ type: "plain_text", label: "status", text: "Working tree clean" });
  });

  test("shows the first question in an ask row", () => {
    expect(
      mapOmpToolDetail(parseToolArgs("ask", { questions: [{ question: "Which file?" }] }), null),
    ).toMatchObject({ type: "plain_text", label: "Which file?" });
  });

  test("shows the question and selected answers after ask completes", () => {
    const detail = mapOmpToolDetail(
      parseToolArgs("ask", { questions: [{ question: "Which colors?" }] }),
      parseToolResult({
        content: [{ type: "text", text: "User selected: Red, Blue" }],
        details: { question: "Which colors?", selectedOptions: ["Red", "Blue"] },
      }),
    );
    expect(detail).toEqual({
      type: "plain_text",
      label: "Which colors?",
      text: "Which colors?\nRed, Blue",
    });
  });

  test("shows meaningful labels for OMP's remaining built-in tools", () => {
    expect(mapOmpToolDetail(parseToolArgs("glob", { pattern: "src/**/*.ts" }), null)).toMatchObject(
      { type: "search", query: "src/**/*.ts", toolName: "glob" },
    );
    expect(
      mapOmpToolDetail(parseToolArgs("ast_grep", { pattern: "console.log($X)" }), null),
    ).toMatchObject({ type: "search", query: "console.log($X)" });
    expect(
      mapOmpToolDetail(parseToolArgs("checkpoint", { goal: "Inspect parser" }), null),
    ).toMatchObject({ type: "plain_text", label: "Inspect parser" });
    expect(
      mapOmpToolDetail(parseToolArgs("manage_skill", { action: "create", name: "demo" }), null),
    ).toMatchObject({ type: "plain_text", label: "create demo" });
    expect(
      mapOmpToolDetail(parseToolArgs("think", { thoughts: "Check the next step" }), null),
    ).toEqual({
      type: "plain_text",
      label: "Thinking",
      text: "Check the next step",
    });
  });

  test("uses OMP ast_grep pat as the search query", () => {
    expect(
      mapOmpToolDetail(parseToolArgs("ast_grep", { pat: "console.log($A)" }), null),
    ).toMatchObject({
      type: "search",
      query: "console.log($A)",
    });
  });

  describe("HTML-form ask", () => {
    const html = [
      "<form>",
      "  <p>The change only touches the staging gateway.</p>",
      "  <fieldset>",
      "    <legend>Rollout scope</legend>",
      '    <label><input type="radio" name="scope" value="all">(Recommended) All three environments</label>',
      '    <label><input type="radio" name="scope" value="one">Staging only</label>',
      "  </fieldset>",
      "</form>",
    ].join("\n");
    const userAnswers = 'User answers:\n{\n  "scope": "all"\n}';

    test("shows the question and the chosen option from OMP 19 answers", () => {
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html }),
          parseToolResult({
            content: [{ type: "text", text: userAnswers }],
            details: {
              answers: [
                {
                  name: "scope",
                  question: "Rollout scope",
                  answer: "(Recommended) All three environments",
                },
              ],
            },
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "Rollout scope",
        text: "Rollout scope\n(Recommended) All three environments",
      });
    });

    test("reads the chosen value against the form when the result has no answers", () => {
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html }),
          parseToolResult({ content: [{ type: "text", text: userAnswers }] }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "Rollout scope",
        text: "Rollout scope\n(Recommended) All three environments",
      });
    });

    test("names the question while the ask is waiting or after it is interrupted", () => {
      expect(mapOmpToolDetail(parseToolArgs("ask", { html }), null)).toMatchObject({
        type: "plain_text",
        label: "Rollout scope",
      });
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html }),
          parseToolResult({
            content: [{ type: "text", text: "Ask interrupted by message" }],
            details: {},
          }),
        ),
      ).toEqual({ type: "plain_text", label: "Rollout scope", text: "Ask interrupted by message" });
    });

    test("uses a lone checkbox option label as the question and Yes as its checked answer", () => {
      const checkboxHtml =
        '<form><label><input type="checkbox" name="agree" value="yes">I accept the terms</label></form>';
      expect(mapOmpToolDetail(parseToolArgs("ask", { html: checkboxHtml }), null)).toMatchObject({
        type: "plain_text",
        label: "I accept the terms",
      });
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html: checkboxHtml }),
          parseToolResult({
            content: [{ type: "text", text: 'User answers:\n{\n  "agree": "yes"\n}' }],
            details: {
              answers: [
                {
                  name: "agree",
                  question: "I accept the terms",
                  answer: "I accept the terms",
                },
              ],
            },
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "I accept the terms",
        text: "I accept the terms\nYes",
      });
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html: checkboxHtml }),
          parseToolResult({
            content: [{ type: "text", text: 'User answers:\n{\n  "agree": "yes"\n}' }],
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "I accept the terms",
        text: "I accept the terms\nYes",
      });
    });

    test("maps multi-field details.answers and handles missing question, missing name, and empty answers", () => {
      const multiHtml = [
        "<form>",
        "  <fieldset>",
        "    <legend>Rollout scope</legend>",
        '    <label><input type="radio" name="scope" value="one">Staging only</label>',
        "  </fieldset>",
        '  <label>Notes <textarea name="notes"></textarea></label>',
        "</form>",
      ].join("\n");
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html: multiHtml }),
          parseToolResult({
            content: [{ type: "text", text: 'User answers:\n{"scope":"one","notes":""}' }],
            details: {
              answers: [
                { name: "scope", answer: "Staging only" },
                { question: "Extra question", answer: "Custom reply" },
                { name: "notes", question: "Notes", answer: "" },
              ],
            },
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "Rollout scope",
        text: "Rollout scope\nStaging only\n\nExtra question\nCustom reply",
      });
    });

    test("maps checkbox arrays, free-text fields, unmatched options, and skips empty values in User answers", () => {
      const multiHtml = [
        "<form>",
        "  <p>Which tools?</p>",
        '  <label><input type="checkbox" name="tools" value="d">Docker</label>',
        '  <label><input type="checkbox" name="tools" value="k">Kubernetes</label>',
        '  <label>Days <input type="number" name="days"></label>',
        '  <label>Note <textarea name="note"></textarea></label>',
        '  <label>Optional <input type="text" name="optional"></label>',
        "</form>",
      ].join("\n");
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html: multiHtml }),
          parseToolResult({
            content: [
              {
                type: "text",
                text: 'User answers:\n{"tools":["d","custom-cli"],"days":7,"note":"keep logs","optional":""}',
              },
            ],
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "Which tools?",
        text: "Which tools?\nDocker, custom-cli\n\nDays\n7\n\nNote\nkeep logs",
      });
    });

    test("falls back to raw text with the form question when User answers JSON is malformed", () => {
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", { html }),
          parseToolResult({
            content: [{ type: "text", text: "User answers:\n{not valid json" }],
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "Rollout scope",
        text: "User answers:\n{not valid json",
      });
    });

    test("preserves legacy multi-question details.results mapping", () => {
      expect(
        mapOmpToolDetail(
          parseToolArgs("ask", {
            questions: [{ question: "Which colors?" }, { question: "Which shape?" }],
          }),
          parseToolResult({
            content: [{ type: "text", text: "raw" }],
            details: {
              results: [
                { question: "Which colors?", selectedOptions: ["Red", "Blue"] },
                { question: "Which shape?", customInput: "Hexagon" },
              ],
            },
          }),
        ),
      ).toEqual({
        type: "plain_text",
        label: "Which colors?",
        text: "Which colors?\nRed, Blue\n\nWhich shape?\nHexagon",
      });
    });
  });

  test("extracts core grep and ls result text from object results without metadata", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("grep", { pattern: "extractTextFromToolResult", path: "src" }),
        parseToolResult({ content: [{ type: "text", text: "src/example.ts:12:match" }] }),
      ),
    ).toEqual({
      type: "search",
      query: "extractTextFromToolResult",
      toolName: "grep",
      content: "src/example.ts:12:match",
    });
    expect(
      mapOmpToolDetail(
        parseToolArgs("ls", { path: "src/server/agent" }),
        parseToolResult({ content: [{ type: "text", text: "agent.ts\ncommands.ts" }] }),
      ),
    ).toEqual({
      type: "search",
      query: "src/server/agent",
      content: "agent.ts\ncommands.ts",
    });
  });

  test("joins multiple grep text blocks and keeps raw-string results", () => {
    expect(
      mapOmpToolDetail(
        parseToolArgs("grep", { pattern: "TODO" }),
        parseToolResult({
          content: [
            { type: "text", text: "src/a.ts:1:TODO fix" },
            { type: "text", text: "src/b.ts:8:TODO later" },
          ],
        }),
      ),
    ).toEqual({
      type: "search",
      query: "TODO",
      toolName: "grep",
      content: "src/a.ts:1:TODO fix\nsrc/b.ts:8:TODO later",
    });
    expect(
      mapOmpToolDetail(
        parseToolArgs("grep", { pattern: "TODO" }),
        parseToolResult("src/a.ts:1:TODO fix"),
      ),
    ).toEqual({
      type: "search",
      query: "TODO",
      toolName: "grep",
      content: "src/a.ts:1:TODO fix",
    });
  });

  test("recognizes OMP's semantic find arguments as a search detail", () => {
    const toolCall = parseToolArgs("find", {
      query: "handleToolResult",
      grep_keywords: ["parseToolResult"],
      path: "packages/server/src",
    });
    expect(toolCall.kind).toBe("find");
    expect(
      mapOmpToolDetail(
        toolCall,
        parseToolResult({
          content: [{ type: "text", text: "packages/server/src/a.ts:9:handleToolResult" }],
        }),
      ),
    ).toEqual({
      type: "search",
      query: "handleToolResult",
      toolName: "search",
      content: "packages/server/src/a.ts:9:handleToolResult",
    });
  });

  test("keeps the removed OMP find pattern contract unrecognized", () => {
    expect(parseToolArgs("find", { pattern: "handleToolResult", limit: 5 }).kind).toBe("unknown");
  });

  describe("OMP tool call detail edge cases", () => {
    test("omits null optional args, strips unknown keys, and rejects non-finite numbers", () => {
      expect(
        parseToolArgs("grep", {
          pattern: "foo",
          path: null,
          glob: "*.ts",
          ignoreCase: true,
          limit: null,
          extra: "stripped",
        }),
      ).toEqual({
        kind: "grep",
        toolName: "grep",
        args: { pattern: "foo", glob: "*.ts", ignoreCase: true },
      });
      expect(parseToolArgs("bash", { command: "ls", timeout: Number.NaN })).toEqual({
        kind: "unknown",
        toolName: "bash",
        args: { command: "ls", timeout: Number.NaN },
      });
      expect(
        parseToolArgs("edit", { path: "a.ts", old_string: "a", oldString: 42, new_string: "b" }),
      ).toEqual({
        kind: "unknown",
        toolName: "edit",
        args: { path: "a.ts", old_string: "a", oldString: 42, new_string: "b" },
      });
      expect(parseToolArgs("bash", { command: "echo ok" }, 123)).toEqual({
        kind: "bash",
        toolName: "bash",
        args: { command: "echo ok" },
      });
    });

    test("validates tool results, strips extra keys on text blocks, and trims xdev execute tool names", () => {
      expect(
        parseToolResult({
          content: [
            { type: "text", text: "ok", extra: true },
            { type: "image", data: "abc" },
          ],
          details: { error: { message: "boom", code: "E_FAIL" } },
          passthroughKey: 1,
        }),
      ).toEqual({
        content: [
          { type: "text", text: "ok" },
          { type: "image", data: "abc" },
        ],
        details: { error: { message: "boom", code: "E_FAIL" } },
        passthroughKey: 1,
      });
      expect(parseToolResult({ details: { error: { message: 123 } } })).toBeNull();
      expect(parseToolResult({ exitCode: Number.POSITIVE_INFINITY })).toBeNull();

      const writeCall = parseToolArgs("write", { path: "a.txt", content: "hi" });
      const xdevResult = parseToolResult({
        content: [{ type: "text", text: "ran" }],
        details: {
          xdev: {
            tool: "  custom_exec  ",
            mode: "execute",
            args: { x: 1 },
            inner: { y: 2 },
          },
        },
      });
      expect(resolveToolCallName(writeCall, xdevResult)).toBe("custom_exec");
      expect(mapToolDetail(writeCall, xdevResult)).toEqual({
        type: "unknown",
        input: { x: 1 },
        output: {
          content: [{ type: "text", text: "ran" }],
          details: { y: 2 },
        },
      });
    });

    test("scans first non-empty line in toolFailureMessage without splitting full output", () => {
      expect(
        toolFailureMessage({
          content: [{ type: "text", text: "\n   \n\t\n  First real error line  \nsecond line" }],
        }),
      ).toBe("First real error line");
      expect(
        toolFailureMessage({
          details: { error: `${"a".repeat(300)}\nsecond line` },
        }),
      ).toBe("a".repeat(240));
      expect(
        toolFailureMessage({
          content: [{ type: "text", text: "   \n  \n" }],
          exitCode: 9,
        }),
      ).toBe("Tool exited with code 9");
    });
  });
});
