import { describe, expect, it } from "vitest";

import { buildToolCallDisplayModel } from "./tool-call-display.js";

describe("shared tool-call display mapping", () => {
  it("builds summary from canonical detail", () => {
    const display = buildToolCallDisplayModel({
      name: "read_file",
      status: "running",
      error: null,
      detail: {
        type: "read",
        filePath: "/tmp/repo/src/index.ts",
      },
      cwd: "/tmp/repo",
    });

    expect(display).toEqual({
      displayName: "Read",
      summary: "src/index.ts",
    });
  });

  it("does not infer summaries from unknown raw detail", () => {
    const display = buildToolCallDisplayModel({
      name: "exec_command",
      status: "running",
      error: null,
      detail: {
        type: "unknown",
        input: { command: "npm test" },
        output: null,
      },
    });

    expect(display).toEqual({
      displayName: "Exec command",
    });
  });

  it("uses sub-agent detail for task label and description", () => {
    const display = buildToolCallDisplayModel({
      name: "task",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        log: "[Read] README.md",
      },
    });

    expect(display).toEqual({
      displayName: "Explore",
      summary: "Inspect repository structure",
    });
  });

  it("builds display model for worktree setup detail", () => {
    const display = buildToolCallDisplayModel({
      name: "paseo_worktree_setup",
      status: "running",
      error: null,
      detail: {
        type: "worktree_setup",
        worktreePath: "/tmp/repo/.paseo/worktrees/repo/branch",
        branchName: "feature-branch",
        log: "==> [1/1] Running: npm install\n",
        commands: [
          {
            index: 1,
            command: "npm install",
            cwd: "/tmp/repo/.paseo/worktrees/repo/branch",
            log: "==> [1/1] Running: npm install\n",
            status: "running",
            exitCode: null,
          },
        ],
      },
    });

    expect(display).toEqual({
      displayName: "Worktree setup",
      summary: "feature-branch",
    });
  });

  it("provides errorText for failed calls", () => {
    const display = buildToolCallDisplayModel({
      name: "shell",
      status: "failed",
      error: { message: "boom" },
      detail: {
        type: "unknown",
        input: null,
        output: null,
      },
    });

    expect(display.errorText).toBe('{\n  "message": "boom"\n}');
  });

  it("labels terminal interaction rows without a summary when no command is available", () => {
    const display = buildToolCallDisplayModel({
      name: "terminal",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        icon: "square_terminal",
      },
    });

    expect(display).toEqual({
      displayName: "Terminal",
    });
  });

  it("uses a titled plain_text detail as the row title", () => {
    const display = buildToolCallDisplayModel({
      name: "execute",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "hzmcp.memory__write_note",
        title: "hzmcp.memory__write_note",
        icon: "wrench",
      },
    });

    expect(display).toEqual({
      displayName: "hzmcp.memory__write_note",
    });
  });

  it("shows the detail summary next to a titled plain_text row", () => {
    const display = buildToolCallDisplayModel({
      name: "execute",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "searxng.searxng_web_search",
        title: "searxng.searxng_web_search",
        summary: "paseo default model",
        icon: "wrench",
      },
    });

    expect(display).toEqual({
      displayName: "searxng.searxng_web_search",
      summary: "paseo default model",
    });
  });

  it("uses the command as terminal interaction summary when available", () => {
    const display = buildToolCallDisplayModel({
      name: "terminal",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "npm run test",
        icon: "square_terminal",
      },
    });

    expect(display).toEqual({
      displayName: "Terminal",
      summary: "npm run test",
    });
  });

  it("humanizes Paseo MCP tool names (Claude Code format)", () => {
    const display = buildToolCallDisplayModel({
      name: "mcp__paseo__create_agent",
      status: "running",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    expect(display.displayName).toBe("Create agent");
  });

  it("humanizes Paseo MCP tool names (Codex format)", () => {
    const display = buildToolCallDisplayModel({
      name: "paseo.create_agent",
      status: "running",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    expect(display.displayName).toBe("Create agent");
  });

  it("humanizes list_agents Paseo tool", () => {
    const display = buildToolCallDisplayModel({
      name: "mcp__paseo__list_agents",
      status: "running",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    expect(display.displayName).toBe("List agents");
  });

  it("does not override speak tool display name", () => {
    const display = buildToolCallDisplayModel({
      name: "speak",
      status: "running",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    expect(display.displayName).toBe("Speak");
  });

  it("labels plan detail rows as Plan", () => {
    const display = buildToolCallDisplayModel({
      name: "plan",
      status: "completed",
      error: null,
      detail: {
        type: "plan",
        text: "### Login Screen\n- Build layout",
      },
    });

    expect(display).toEqual({
      displayName: "Plan",
    });
  });
});

describe("MCP tool-call display", () => {
  const base = { status: "completed" as const, error: null };
  const unknown = { type: "unknown" as const, input: {}, output: null };

  it.each([
    "mcp__test_mcp__echo_ping",
    "test_mcp.echo_ping",
    "test_mcp / echo_ping",
    "test_mcp_echo_ping",
    "other",
  ])("labels a %s call by its identity", (name) => {
    const display = buildToolCallDisplayModel({
      ...base,
      name,
      mcp: { server: "test_mcp", tool: "echo_ping" },
      detail: unknown,
    });

    expect(display.displayName).toBe("test_mcp.echo_ping");
  });

  it("recognizes a Paseo tool whose name does not spell it", () => {
    const display = buildToolCallDisplayModel({
      ...base,
      name: "other",
      mcp: { server: "paseo", tool: "list_agents" },
      detail: unknown,
    });

    expect(display.displayName).toBe("List agents");
  });

  it("does not treat another server's tool as Paseo's because of its name", () => {
    const display = buildToolCallDisplayModel({
      ...base,
      name: "paseo_tools.list_agents",
      mcp: { server: "acme", tool: "list_agents" },
      detail: unknown,
    });

    expect(display.displayName).toBe("acme.list_agents");
  });

  it("keeps the Speak label for the speak tool", () => {
    const display = buildToolCallDisplayModel({
      ...base,
      name: "speak",
      mcp: { server: "paseo", tool: "speak" },
      detail: unknown,
    });

    expect(display.displayName).toBe("Speak");
  });

  it("keeps the label a canonical detail provides", () => {
    const display = buildToolCallDisplayModel({
      ...base,
      name: "mcp__test_mcp__run",
      mcp: { server: "test_mcp", tool: "run" },
      detail: { type: "shell", command: "ls" },
    });

    expect(display).toEqual({ displayName: "Shell", summary: "ls" });
  });
});
