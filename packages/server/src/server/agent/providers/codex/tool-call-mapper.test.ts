import { describe, expect, it } from "vitest";

import {
  codexApplyPatchToUnifiedDiff,
  contentToDeletionDiff,
  extractPatchPrimaryFilePath,
  looksLikeCodexApplyPatch,
  mapCodexToolCallEnvelope,
  mapCodexToolCallFromThreadItem,
} from "./tool-call-mapper.js";

function expectMapped<T>(item: T | null): T {
  expect(item).not.toBeNull();
  return item as T;
}

describe("codex tool-call mapper", () => {
  it.each([
    { server: "test_mcp", tool: "echo_ping", mcp: { server: "test_mcp", tool: "echo_ping" } },
    { server: "paseo", tool: "speak", mcp: { server: "paseo", tool: "speak" } },
    { server: undefined, tool: "echo_ping", mcp: undefined },
  ])("keeps the MCP identity of $tool from server $server", ({ server, tool, mcp }) => {
    const item = mapCodexToolCallFromThreadItem({
      type: "mcpToolCall",
      id: "codex-mcp-1",
      status: "completed",
      server,
      tool,
      arguments: {},
    });

    expect(expectMapped(item).mcp).toEqual(mcp);
  });

  it("maps commandExecution start into running canonical call", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "codex-call-1",
        status: "running",
        command: "pwd",
        cwd: "/tmp/repo",
      }),
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-call-1",
      name: "shell",
      status: "running",
      error: null,
      detail: {
        type: "shell",
        command: "pwd",
        cwd: "/tmp/repo",
      },
    });
  });

  it("unwraps shell wrapper arrays for commandExecution", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "codex-call-wrapper-array",
        status: "running",
        command: ["/bin/zsh", "-lc", "echo hello"],
        cwd: "/tmp/repo",
      }),
    );

    expect(item.detail).toEqual({
      type: "shell",
      command: "echo hello",
      cwd: "/tmp/repo",
    });
  });

  it.each(['/bin/zsh -lc "echo hello"', '/usr/bin/zsh -lc "echo hello"'])(
    "unwraps zsh wrapper strings for commandExecution: %s",
    (command) => {
      const item = expectMapped(
        mapCodexToolCallFromThreadItem({
          type: "commandExecution",
          id: "codex-call-wrapper-string",
          status: "running",
          command,
          cwd: "/tmp/repo",
        }),
      );

      expect(item.detail).toEqual({
        type: "shell",
        command: "echo hello",
        cwd: "/tmp/repo",
      });
    },
  );

  it("unwraps pwsh wrapper strings for commandExecution on Windows", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "codex-call-wrapper-pwsh-string",
        status: "running",
        command:
          '"C:\\Users\\example\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -NoLogo -NoProfile -Command "echo hello"',
        cwd: "C:\\repo",
      }),
    );

    expect(item.detail).toEqual({
      type: "shell",
      command: "echo hello",
      cwd: "C:\\repo",
    });
  });

  it("keeps a quoted PowerShell payload intact after removing launch flags", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "codex-call-wrapper-powershell-quoted-payload",
        status: "running",
        command: "powershell.exe -NoProfile -Command \"Get-ChildItem 'C:\\work space'\"",
        cwd: "C:\\repo",
      }),
    );

    expect(item.detail).toEqual({
      type: "shell",
      command: "Get-ChildItem 'C:\\work space'",
      cwd: "C:\\repo",
    });
  });

  it("unwraps cmd wrapper arrays for commandExecution on Windows", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "codex-call-wrapper-cmd-array",
        status: "running",
        command: ["cmd.exe", "/c", "echo hello"],
        cwd: "C:\\repo",
      }),
    );

    expect(item.detail).toEqual({
      type: "shell",
      command: "echo hello",
      cwd: "C:\\repo",
    });
  });

  it("keeps only command output body when commandExecution output is wrapped in shell envelope", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "codex-call-envelope-output",
        status: "completed",
        command: "echo hello",
        cwd: "/tmp/repo",
        aggregatedOutput:
          'Chunk ID: e87d40\nWall time: 0.0521 seconds\nProcess exited with code 0\nOriginal token count: 192\nOutput:\n214  export type AgentPermissionRequestKind = "tool";',
        exitCode: 0,
      }),
    );

    expect(item.detail).toEqual({
      type: "shell",
      command: "echo hello",
      cwd: "/tmp/repo",
      output: '214  export type AgentPermissionRequestKind = "tool";',
      exitCode: 0,
    });
  });

  it.each([1, 127])("reports command exit code %i without changing failed status", (exitCode) => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "failed-search",
        status: "failed",
        command: "rg missing existing.txt",
        aggregatedOutput: "diagnostic output",
        exitCode,
      }),
    );

    expect(item).toMatchObject({
      status: "failed",
      error: { message: `Command exited with code ${exitCode}` },
      detail: {
        type: "shell",
        command: "rg missing existing.txt",
        output: "diagnostic output",
        exitCode,
      },
    });
  });

  it.each([-1, null])("keeps generic failure for an invocation failure: %s", (exitCode) => {
    expect(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "invocation-failure",
        status: "failed",
        command: "pwd",
        exitCode,
      }),
    ).toMatchObject({ status: "failed", error: { message: "Tool call failed" } });
  });

  it("preserves an explicit command error even with an exit code", () => {
    expect(
      mapCodexToolCallFromThreadItem({
        type: "commandExecution",
        id: "invocation-failure",
        status: "failed",
        command: "pwd",
        exitCode: 1,
        error: { message: "Invocation denied", code: "DENIED" },
      }),
    ).toMatchObject({ status: "failed", error: { message: "Invocation denied", code: "DENIED" } });
  });

  it("maps running known tool variants with detail for early summaries", () => {
    const readItem = mapCodexToolCallFromThreadItem(
      {
        type: "mcpToolCall",
        id: "codex-running-read",
        status: "running",
        tool: "read_file",
        arguments: { path: "/tmp/repo/README.md" },
        result: null,
      },
      { cwd: "/tmp/repo" },
    );
    expect(expectMapped(readItem).detail).toEqual({
      type: "read",
      filePath: "README.md",
    });

    const writeItem = mapCodexToolCallFromThreadItem(
      {
        type: "mcpToolCall",
        id: "codex-running-write",
        status: "running",
        tool: "write_file",
        arguments: { file_path: "/tmp/repo/src/new.ts" },
        result: null,
      },
      { cwd: "/tmp/repo" },
    );
    expect(expectMapped(writeItem).detail).toEqual({
      type: "write",
      filePath: "src/new.ts",
    });

    const editItem = mapCodexToolCallFromThreadItem(
      {
        type: "mcpToolCall",
        id: "codex-running-edit",
        status: "running",
        tool: "apply_patch",
        arguments: { file_path: "/tmp/repo/src/index.ts" },
        result: null,
      },
      { cwd: "/tmp/repo" },
    );
    expect(expectMapped(editItem).detail).toEqual({
      type: "edit",
      filePath: "src/index.ts",
    });

    const searchItem = mapCodexToolCallFromThreadItem({
      type: "webSearch",
      id: "codex-running-search",
      status: "running",
      query: "codex timeline",
      action: null,
    });
    expect(expectMapped(searchItem).detail).toEqual({
      type: "search",
      query: "codex timeline",
      toolName: "web_search",
    });
  });

  it("accepts a nullable prompt in completed collaboration control items", () => {
    expect(
      mapCodexToolCallFromThreadItem({
        type: "collabAgentToolCall",
        id: "wait-child",
        tool: "wait",
        prompt: null,
        status: "completed",
        receiverThreadIds: ["child"],
        agentsStates: { child: { status: "completed" } },
      }),
    ).toMatchObject({ callId: "wait-child", status: "completed" });
  });

  it("maps collabAgentToolCall into canonical sub-agent detail", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "collabAgentToolCall",
      id: "call-sub-agent-1",
      tool: "spawnAgent",
      status: "completed",
      prompt: "Inspect the Codex stream path.",
      receiverThreadIds: ["child-thread-1"],
      agentsStates: {
        "child-thread-1": { status: "pendingInit", message: null },
      },
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: "call-sub-agent-1",
      name: "Sub-agent",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Sub-agent",
        description: "Inspect the Codex stream path.",
        log: "",
        actions: [],
      },
    });
  });

  it.each([
    ["started", "running"],
    ["interacted", "running"],
    ["interrupted", "canceled"],
  ] as const)("maps subAgentActivity %s into canonical sub-agent detail", (kind, status) => {
    const item = mapCodexToolCallFromThreadItem({
      type: "subAgentActivity",
      id: `activity-${kind}`,
      kind,
      agentThreadId: "child-thread-1",
      agentPath: "/root/research/investigator",
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: `activity-${kind}`,
      name: "Sub-agent",
      status,
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Research / Investigator",
        description: "research/investigator",
        log: "",
        actions: [],
      },
    });
  });

  it("preserves an empty subAgentActivity path as an empty description", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "subAgentActivity",
      id: "activity-empty-path",
      kind: "started",
      agentThreadId: "child-thread-empty-path",
      agentPath: "",
    });

    expect(item).toMatchObject({
      detail: { type: "sub_agent", description: "" },
    });
  });

  it("humanizes a subagent task name for display", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "subAgentActivity",
      id: "activity-human-name",
      kind: "started",
      agentThreadId: "child-thread-human-name",
      agentPath: "/root/hello_one",
    });

    expect(item).toMatchObject({
      detail: {
        type: "sub_agent",
        subAgentType: "Hello one",
        description: "hello_one",
      },
    });
  });

  it("uses only the final segment of a subAgentActivity path outside the root namespace", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "subAgentActivity",
      id: "activity-external-path",
      kind: "started",
      agentThreadId: "child-thread-external-path",
      agentPath: "/tmp/native/investigator",
    });

    expect(item).toMatchObject({
      detail: {
        type: "sub_agent",
        subAgentType: "Investigator",
        description: "investigator",
      },
    });
  });

  it("uses only the final segment of a Windows subAgentActivity path", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "subAgentActivity",
      id: "activity-windows-path",
      kind: "started",
      agentThreadId: "child-thread-windows-path",
      agentPath: "C:\\Users\\dev\\agents\\investigator",
    });

    expect(item).toMatchObject({
      detail: {
        type: "sub_agent",
        subAgentType: "Investigator",
        description: "investigator",
      },
    });
  });

  it("does not fail a collabAgentToolCall from child error state alone", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "collabAgentToolCall",
      id: "call-sub-agent-transient-child-error",
      tool: "spawnAgent",
      status: "completed",
      prompt: "Inspect the Codex stream path.",
      receiverThreadIds: ["child-thread-1"],
      agentsStates: {
        "child-thread-1": { status: "error", message: "Sub-agent failed" },
      },
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: "call-sub-agent-transient-child-error",
      name: "Sub-agent",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Sub-agent",
        description: "Inspect the Codex stream path.",
        log: "",
        actions: [],
      },
    });
  });

  it("still fails a collabAgentToolCall from an explicitly failed child state", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "collabAgentToolCall",
      id: "call-sub-agent-child-failed",
      tool: "spawnAgent",
      status: "completed",
      prompt: "Inspect the Codex stream path.",
      receiverThreadIds: ["child-thread-1"],
      agentsStates: {
        "child-thread-1": { status: "failed", message: "Child failed" },
      },
    });

    expect(item).toEqual({
      type: "tool_call",
      callId: "call-sub-agent-child-failed",
      name: "Sub-agent",
      status: "failed",
      error: { message: "Sub-agent failed" },
      detail: {
        type: "sub_agent",
        subAgentType: "Sub-agent",
        description: "Inspect the Codex stream path.",
        log: "",
        actions: [],
      },
    });
  });

  it.each([
    ["shutdown", "canceled"],
    ["notFound", "failed"],
  ] as const)("maps terminal child state %s to %s", (childStatus, expectedStatus) => {
    const item = mapCodexToolCallFromThreadItem({
      type: "collabAgentToolCall",
      id: `call-sub-agent-${childStatus}`,
      tool: "closeAgent",
      status: "completed",
      receiverThreadIds: ["child-thread-1"],
      agentsStates: {
        "child-thread-1": { status: childStatus, message: null },
      },
    });

    expect(item).toMatchObject({
      type: "tool_call",
      callId: `call-sub-agent-${childStatus}`,
      status: expectedStatus,
    });
  });

  it("maps mcp read_file completion with detail", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem(
        {
          type: "mcpToolCall",
          id: "codex-call-2",
          status: "completed",
          tool: "read_file",
          arguments: { path: "/tmp/repo/README.md" },
          result: { content: "hello" },
        },
        { cwd: "/tmp/repo" },
      ),
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-call-2",
      name: "read_file",
      status: "completed",
      error: null,
      detail: {
        type: "read",
        filePath: "README.md",
        content: "hello",
      },
    });
  });

  it("retains read_file content when provider returns content array objects", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem(
        {
          type: "mcpToolCall",
          id: "codex-read-array",
          status: "completed",
          tool: "read_file",
          arguments: { path: "/tmp/repo/README.md" },
          result: {
            content: [
              { type: "text", text: "line one" },
              { type: "text", text: "line two" },
            ],
          },
        },
        { cwd: "/tmp/repo" },
      ),
    );

    expect(item.detail).toEqual({
      type: "read",
      filePath: "README.md",
      content: "line one\nline two",
    });
  });

  it("truncates large diff payloads deterministically in canonical detail", () => {
    const hugeDiff = `@@\\n-${"a".repeat(14_000)}\\n+${"b".repeat(14_000)}\\n`;
    const item = expectMapped(
      mapCodexToolCallFromThreadItem(
        {
          type: "fileChange",
          id: "codex-diff-1",
          status: "completed",
          changes: [{ path: "/tmp/repo/src/index.ts", kind: "modify", diff: hugeDiff }],
        },
        { cwd: "/tmp/repo" },
      ),
    );

    expect(item.status).toBe("completed");
    expect(item.detail.type).toBe("edit");
    expect(item.detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/index.ts",
        "type": "edit",
        "unifiedDiff": "@@\\n-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
      ...[truncated 27 chars]",
      }
    `);
    expect(String(item.detail.unifiedDiff).length).toBeLessThan(hugeDiff.length);
  });

  it("maps fileChange content fallback into editable text when unified diff is absent", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem(
        {
          type: "fileChange",
          id: "codex-content-1",
          status: "completed",
          changes: [
            {
              path: "/tmp/repo/src/content-only.ts",
              kind: "modify",
              content: "line one\nline two\n",
            },
          ],
        },
        { cwd: "/tmp/repo" },
      ),
    );

    expect(item.detail).toEqual({
      type: "edit",
      filePath: "src/content-only.ts",
      newString: "line one\nline two\n",
    });
  });

  it.each([
    ["inProgress", "running"],
    ["completed", "completed"],
  ])("keeps both fileChange diffs when the patch is %s", (status, expectedStatus) => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-two-files",
        status,
        changes: [
          {
            path: "/tmp/repo/alpha.txt",
            kind: { type: "update", move_path: null },
            diff: "@@ -1 +1 @@\n-color = blue\n+color = green\n",
          },
          {
            path: "/tmp/repo/beta.txt",
            kind: { type: "update", move_path: null },
            diff: "@@ -1 +1 @@\n-size = small\n+size = large\n",
          },
        ],
      },
      { cwd: "/tmp/repo" },
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-two-files",
      name: "apply_patch",
      status: expectedStatus,
      error: null,
      detail: {
        type: "edit",
        filePath: "alpha.txt",
        unifiedDiff: [
          "diff --git a/alpha.txt b/alpha.txt",
          "--- a/alpha.txt",
          "+++ b/alpha.txt",
          "@@ -1 +1 @@",
          "-color = blue",
          "+color = green",
          "",
          "diff --git a/beta.txt b/beta.txt",
          "--- a/beta.txt",
          "+++ b/beta.txt",
          "@@ -1 +1 @@",
          "-size = small",
          "+size = large",
        ].join("\n"),
      },
    });
  });

  it("uses the move destination in generated multi-file diff headers", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-moved-file",
        status: "completed",
        changes: [
          {
            path: "/tmp/repo/old.txt",
            kind: { type: "update", move_path: "/tmp/repo/new.txt" },
            diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
          {
            path: "/tmp/repo/other.txt",
            kind: { type: "update", move_path: null },
            diff: "@@ -1 +1 @@\n-before\n+after\n",
          },
        ],
      },
      { cwd: "/tmp/repo" },
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-moved-file",
      name: "apply_patch",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath: "old.txt",
        unifiedDiff: [
          "diff --git a/old.txt b/new.txt",
          "--- a/old.txt",
          "+++ b/new.txt",
          "@@ -1 +1 @@",
          "-old",
          "+new",
          "",
          "diff --git a/other.txt b/other.txt",
          "--- a/other.txt",
          "+++ b/other.txt",
          "@@ -1 +1 @@",
          "-before",
          "+after",
        ].join("\n"),
      },
    });
  });

  it("keeps update, add, and delete changes in one fileChange diff", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-mixed-files",
        status: "completed",
        changes: [
          {
            path: "/tmp/repo/alpha.txt",
            kind: { type: "update", move_path: null },
            diff: "--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1 +1 @@\n-blue\n+green\n",
          },
          { path: "/tmp/repo/new.txt", kind: { type: "add" }, diff: "new\n\nvalue\n" },
          { path: "/tmp/repo/old.txt", kind: { type: "delete" }, diff: "old\n\nvalue\n" },
        ],
      },
      { cwd: "/tmp/repo" },
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-mixed-files",
      name: "apply_patch",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath: "alpha.txt",
        unifiedDiff: [
          "diff --git a/alpha.txt b/alpha.txt",
          "--- a/alpha.txt",
          "+++ b/alpha.txt",
          "@@ -1 +1 @@",
          "-blue",
          "+green",
          "",
          "diff --git a/new.txt b/new.txt",
          "--- /dev/null",
          "+++ b/new.txt",
          "@@ -0,0 +1,3 @@",
          "+new",
          "+",
          "+value",
          "",
          "diff --git a/old.txt b/old.txt",
          "--- a/old.txt",
          "+++ /dev/null",
          "@@ -1,3 +0,0 @@",
          "-old",
          "-",
          "-value",
        ].join("\n"),
      },
    });
  });

  it("maps fileChange object-style change payloads keyed by path", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem(
        {
          type: "fileChange",
          id: "codex-content-object-map",
          status: "completed",
          changes: {
            "/tmp/repo/src/object-map.ts": {
              type: "modify",
              unified_diff: "@@\n-old\n+new\n",
            },
          },
        },
        { cwd: "/tmp/repo" },
      ),
    );

    expect(item.detail).toEqual({
      type: "edit",
      filePath: "src/object-map.ts",
      unifiedDiff: "@@\n-old\n+new\n",
    });
  });

  it("maps fileChange array payloads that use file_path aliases", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem(
        {
          type: "fileChange",
          id: "codex-content-file-path-alias",
          status: "completed",
          changes: [
            {
              file_path: "/tmp/repo/src/file-path-alias.ts",
              kind: "modify",
              patch: "@@\n-before\n+after\n",
            },
          ],
        },
        { cwd: "/tmp/repo" },
      ),
    );

    expect(item.detail).toEqual({
      type: "edit",
      filePath: "src/file-path-alias.ts",
      unifiedDiff: "@@\n-before\n+after\n",
    });
  });

  it("maps write/edit/search known variants with distinct detail types", () => {
    const writeItem = mapCodexToolCallFromThreadItem(
      {
        type: "mcpToolCall",
        id: "codex-write-1",
        status: "completed",
        tool: "write_file",
        arguments: { file_path: "/tmp/repo/src/new.ts", content: "export {}" },
        result: null,
      },
      { cwd: "/tmp/repo" },
    );
    expect(expectMapped(writeItem).detail).toEqual({
      type: "write",
      filePath: "src/new.ts",
      content: "export {}",
    });

    const editItem = mapCodexToolCallFromThreadItem(
      {
        type: "mcpToolCall",
        id: "codex-edit-1",
        status: "completed",
        tool: "apply_patch",
        arguments: { file_path: "/tmp/repo/src/index.ts", patch: "@@\\n-a\\n+b\\n" },
        result: null,
      },
      { cwd: "/tmp/repo" },
    );
    expect(expectMapped(editItem).detail).toEqual({
      type: "edit",
      filePath: "src/index.ts",
      unifiedDiff: "@@\\n-a\\n+b\\n",
    });

    const searchItem = mapCodexToolCallFromThreadItem({
      type: "webSearch",
      id: "codex-search-1",
      status: "completed",
      query: "codex timeline",
      action: { results: [] },
    });
    expect(expectMapped(searchItem).detail).toEqual({
      type: "search",
      query: "codex timeline",
      toolName: "web_search",
    });
  });

  it("maps Codex web search results to webResults", () => {
    const opened = mapCodexToolCallFromThreadItem({
      type: "webSearch",
      id: "codex-open-page",
      status: "completed",
      query: "https://chatgpt.com/s/t_example",
      action: { type: "openPage", url: "https://chatgpt.com/s/t_example" },
      results: [
        {
          type: "text_result",
          domain: "chatgpt.com",
          ref_id: "turn0view0",
          snippet: "Total lines: 40",
          title: "ChatGPT - Example plan",
          url: "https://chatgpt.com/s/t_example",
        },
      ],
    });
    expect(expectMapped(opened).detail).toEqual({
      type: "search",
      query: "https://chatgpt.com/s/t_example",
      toolName: "web_search",
      webResults: [{ title: "ChatGPT - Example plan", url: "https://chatgpt.com/s/t_example" }],
    });

    const searched = mapCodexToolCallFromThreadItem({
      type: "webSearch",
      id: "codex-search-results",
      status: "completed",
      query: "react native onLayout",
      action: { type: "search", query: "react native onLayout", queries: null },
      results: [
        { type: "text_result", title: "View", url: "https://reactnative.dev/docs/view" },
        { type: "text_result", title: "View (again)", url: "https://reactnative.dev/docs/view" },
        { type: "text_result", title: null, url: "https://github.com/facebook/react-native" },
        { type: "text_result", title: "Local", url: "file:///etc/hosts" },
        { type: "image_result", thumbnail_url: "https://example.com/a.png" },
        "plain text summary",
      ],
    });
    expect(expectMapped(searched).detail).toEqual({
      type: "search",
      query: "react native onLayout",
      toolName: "web_search",
      webResults: [
        { title: "View", url: "https://reactnative.dev/docs/view" },
        {
          title: "https://github.com/facebook/react-native",
          url: "https://github.com/facebook/react-native",
        },
      ],
    });
    expect(expectMapped(searched).status).toBe("completed");

    const noResults = mapCodexToolCallFromThreadItem({
      type: "webSearch",
      id: "codex-search-empty",
      status: "completed",
      query: "nothing here",
      action: { type: "search", query: "nothing here" },
      results: [],
    });
    expect(expectMapped(noResults).detail).toEqual({
      type: "search",
      query: "nothing here",
      toolName: "web_search",
    });
  });

  it("maps results for a page opened by reference ID without a display query", () => {
    const mapped = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "webSearch",
        id: "codex-open-by-reference",
        status: "completed",
        query: "",
        action: { type: "other" },
        results: [
          {
            type: "text_result",
            ref_id: "turn0view0",
            title: "Example page",
            url: "https://example.com/page",
          },
        ],
      }),
    );

    expect(mapped.detail).toEqual({
      type: "search",
      query: "",
      toolName: "web_search",
      webResults: [{ title: "Example page", url: "https://example.com/page" }],
    });
    expect(mapped.status).toBe("completed");
  });

  it("maps failed tool calls with required error", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "mcpToolCall",
        id: "codex-call-3",
        status: "failed",
        server: "custom",
        tool: "run",
        arguments: { foo: "bar" },
        result: null,
        error: { message: "boom" },
      }),
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-call-3",
      name: "custom.run",
      mcp: { server: "custom", tool: "run" },
      status: "failed",
      error: { message: "boom" },
      detail: {
        type: "unknown",
        input: { foo: "bar" },
        output: null,
      },
    });
  });

  it.each([
    {
      type: "commandExecution",
      id: "codex-declined-command",
      status: "declined",
      command: "printf ok > /outside/permission.txt",
      cwd: "/tmp/repo",
      aggregatedOutput: null,
      exitCode: null,
    },
    {
      type: "fileChange",
      id: "codex-declined-patch",
      status: "declined",
      changes: [],
    },
  ])("settles a declined $type as failed instead of running", (threadItem) => {
    const item = expectMapped(mapCodexToolCallFromThreadItem(threadItem));

    expect(item.callId).toBe(threadItem.id);
    expect(item.status).toBe("failed");
  });

  it("maps unknown tools to unknown detail with raw payloads", () => {
    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-call-4",
        name: "my_custom_tool",
        input: { foo: "bar" },
        output: { ok: true },
      }),
    );

    expect(item.status).toBe("completed");
    expect(item.error).toBeNull();
    expect(item.detail).toEqual({
      type: "unknown",
      input: { foo: "bar" },
      output: { ok: true },
    });
    expect(item.callId).toBe("codex-call-4");
  });

  it("maps apply_patch tool-call calls with raw patch input into edit detail", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: /tmp/repo/src/index.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");
    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-call-apply",
        name: "apply_patch",
        input: patch,
        output: '{"output":"Success. Updated the following files:\\nM src/index.ts\\n"}',
        cwd: "/tmp/repo",
      }),
    );

    expect(item.status).toBe("completed");
    expect(item.error).toBeNull();
    expect(item.detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/index.ts",
        "type": "edit",
        "unifiedDiff": "diff --git a//tmp/repo/src/index.ts b//tmp/repo/src/index.ts
      --- a//tmp/repo/src/index.ts
      +++ b//tmp/repo/src/index.ts
      @@
      -old
      +new",
      }
    `);
  });

  it("maps apply_patch object content payloads into unified diff detail", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: /tmp/repo/src/object.ts",
      "@@",
      "-before",
      "+after",
      "*** End Patch",
    ].join("\n");

    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-call-apply-object",
        name: "apply_patch",
        input: {
          path: "/tmp/repo/src/object.ts",
          content: patch,
        },
        output: null,
        cwd: "/tmp/repo",
      }),
    );

    expect(item.detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/object.ts",
        "type": "edit",
        "unifiedDiff": "diff --git a//tmp/repo/src/object.ts b//tmp/repo/src/object.ts
      --- a//tmp/repo/src/object.ts
      +++ b//tmp/repo/src/object.ts
      @@
      -before
      +after",
      }
    `);
  });

  it("maps fileChange content that contains codex patch envelopes as unified diffs", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: /tmp/repo/src/from-file-change.ts",
      "@@",
      "-alpha",
      "+beta",
      "*** End Patch",
    ].join("\n");

    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-file-change-patch-content",
        status: "completed",
        changes: [{ path: "/tmp/repo/src/from-file-change.ts", kind: "modify", content: patch }],
      },
      { cwd: "/tmp/repo" },
    );

    expect(expectMapped(item).detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/from-file-change.ts",
        "type": "edit",
        "unifiedDiff": "diff --git a//tmp/repo/src/from-file-change.ts b//tmp/repo/src/from-file-change.ts
      --- a//tmp/repo/src/from-file-change.ts
      +++ b//tmp/repo/src/from-file-change.ts
      @@
      -alpha
      +beta",
      }
    `);
  });

  it("maps path-only fileChange payloads to unknown detail instead of empty edit detail", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-file-change-path-only",
        status: "completed",
        changes: [{ path: "/tmp/repo/src/path-only.ts", kind: "modify" }],
      },
      { cwd: "/tmp/repo" },
    );

    expect(expectMapped(item).detail).toEqual({
      type: "unknown",
      input: {
        files: [{ path: "src/path-only.ts", kind: "modify" }],
      },
      output: {
        files: [{ path: "src/path-only.ts", kind: "modify" }],
      },
    });
  });

  it("maps multi-file path-only updates to unknown detail", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-multi-file-path-only",
        status: "completed",
        changes: [
          { path: "/tmp/repo/first.ts", kind: "modify" },
          { path: "/tmp/repo/second.ts", kind: { type: "update", move_path: null } },
        ],
      },
      { cwd: "/tmp/repo" },
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-multi-file-path-only",
      name: "apply_patch",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          files: [
            { path: "first.ts", kind: "modify" },
            { path: "second.ts", kind: "update" },
          ],
        },
        output: {
          files: [
            { path: "first.ts", kind: "modify" },
            { path: "second.ts", kind: "update" },
          ],
        },
      },
    });
  });

  it("maps path-only apply_patch tool-call payloads to unknown detail instead of empty edit detail", () => {
    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-call-apply-path-only",
        name: "apply_patch",
        input: { path: "/tmp/repo/src/path-only-tool-call.ts" },
        output: { files: [{ path: "/tmp/repo/src/path-only-tool-call.ts", kind: "modify" }] },
        cwd: "/tmp/repo",
      }),
    );

    expect(item.detail).toEqual({
      type: "unknown",
      input: { path: "/tmp/repo/src/path-only-tool-call.ts" },
      output: { files: [{ path: "/tmp/repo/src/path-only-tool-call.ts", kind: "modify" }] },
    });
  });

  it("normalizes codex paseo speak mcp calls and extracts spoken text", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "mcpToolCall",
        id: "codex-speak-thread-1",
        status: "completed",
        server: "paseo",
        tool: "speak",
        arguments: { text: "Voice response from Codex." },
        result: { ok: true },
      }),
    );

    expect(item.name).toBe("speak");
    expect(item.detail).toEqual({
      type: "unknown",
      input: "Voice response from Codex.",
      output: null,
    });
  });

  it("replaces mcp image result blocks with placeholder text in tool output", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "mcpToolCall",
        id: "codex-browser-screenshot",
        status: "completed",
        server: "paseo",
        tool: "browser_screenshot",
        arguments: { browserId: "11111111-1111-4111-8111-111111111111" },
        result: {
          content: [
            { type: "text", text: "Captured browser screenshot (1x1)." },
            { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
          ],
        },
      }),
    );

    expect(item).toEqual({
      type: "tool_call",
      callId: "codex-browser-screenshot",
      name: "paseo.browser_screenshot",
      mcp: { server: "paseo", tool: "browser_screenshot" },
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { browserId: "11111111-1111-4111-8111-111111111111" },
        output: {
          content: [
            { type: "text", text: "Captured browser screenshot (1x1)." },
            { type: "text", text: "[image]" },
          ],
        },
      },
    });
    expect(JSON.stringify(item)).not.toContain("iVBORw0KGgo=");
  });

  it("normalizes codex paseo_voice.speak mcp calls and extracts spoken text", () => {
    const item = expectMapped(
      mapCodexToolCallFromThreadItem({
        type: "mcpToolCall",
        id: "codex-speak-thread-2",
        status: "completed",
        server: "paseo_voice",
        tool: "speak",
        arguments: { text: "Voice response from Codex via paseo_voice." },
        result: { ok: true },
      }),
    );

    expect(item.name).toBe("speak");
    expect(item.detail).toEqual({
      type: "unknown",
      input: "Voice response from Codex via paseo_voice.",
      output: null,
    });
  });

  it("normalizes codex paseo speak tool-call names and extracts spoken text", () => {
    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-speak-tool-call-1",
        name: "paseo.speak",
        input: { text: "Tool call speech text." },
        output: { ok: true },
      }),
    );

    expect(item.name).toBe("speak");
    expect(item.detail).toEqual({
      type: "unknown",
      input: "Tool call speech text.",
      output: null,
    });
  });

  it("drops tool-call tool calls when callId is missing", () => {
    const item = mapCodexToolCallEnvelope({
      callId: null,
      name: "read_file",
      input: { path: "/tmp/repo/README.md" },
      output: { content: "hello" },
    });

    expect(item).toBeNull();
  });

  it("drops thread mcp tool calls when id is missing", () => {
    const item = mapCodexToolCallFromThreadItem({
      type: "mcpToolCall",
      status: "completed",
      tool: "read_file",
      arguments: { path: "/tmp/repo/README.md" },
      result: { content: "hello" },
    });

    expect(item).toBeNull();
  });

  it("maps apply_patch with Delete File directive into edit detail with removed lines", () => {
    const patch = [
      "*** Begin Patch",
      "*** Delete File: /tmp/repo/src/dead-module.ts",
      "*** End Patch",
    ].join("\n");
    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-delete-tool-call",
        name: "apply_patch",
        input: patch,
        output:
          '{"output":"Success. Updated the following files:\\nD /tmp/repo/src/dead-module.ts\\n"}',
        cwd: "/tmp/repo",
      }),
    );

    expect(item.status).toBe("completed");
    expect(item.detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/dead-module.ts",
        "type": "edit",
        "unifiedDiff": "diff --git a//tmp/repo/src/dead-module.ts b//tmp/repo/src/dead-module.ts
      --- a//tmp/repo/src/dead-module.ts
      +++ /dev/null",
      }
    `);
  });

  it("maps multi-file apply_patch with update + delete into edit detail referencing the deleted file", () => {
    // Exact data shape from real Codex tool-call: update one file, delete another
    const patch = [
      "*** Begin Patch",
      "*** Update File: /tmp/repo/src/app/index.tsx",
      "@@",
      ' import { useEffect } from "react";',
      '-import { WELCOME_ROUTE } from "@/app-support/index-startup";',
      "+",
      '+const WELCOME_ROUTE = "/welcome";',
      "*** Delete File: /tmp/repo/src/app-support/index-startup.ts",
      "*** End Patch",
    ].join("\n");

    const item = expectMapped(
      mapCodexToolCallEnvelope({
        callId: "codex-delete-multi",
        name: "apply_patch",
        input: patch,
        output: JSON.stringify({
          output:
            "Success. Updated the following files:\nM /tmp/repo/src/app/index.tsx\nD /tmp/repo/src/app-support/index-startup.ts\n",
          metadata: { exit_code: 0, duration_seconds: 0.0 },
        }),
        cwd: "/tmp/repo",
      }),
    );

    expect(item.detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/app/index.tsx",
        "type": "edit",
        "unifiedDiff": "diff --git a//tmp/repo/src/app/index.tsx b//tmp/repo/src/app/index.tsx
      --- a//tmp/repo/src/app/index.tsx
      +++ b//tmp/repo/src/app/index.tsx
      @@
       import { useEffect } from "react";
      -import { WELCOME_ROUTE } from "@/app-support/index-startup";
      +
      +const WELCOME_ROUTE = "/welcome";

      diff --git a//tmp/repo/src/app-support/index-startup.ts b//tmp/repo/src/app-support/index-startup.ts
      --- a//tmp/repo/src/app-support/index-startup.ts
      +++ /dev/null",
      }
    `);
  });

  it("maps fileChange delete with content as removed lines, not added lines", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-file-delete-with-content",
        status: "completed",
        changes: [
          {
            path: "/tmp/repo/src/dead-module.ts",
            kind: "delete",
            content: 'export const FOO = "bar";\nexport function hello() {}\n',
          },
        ],
      },
      { cwd: "/tmp/repo" },
    );

    expect(expectMapped(item).detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/dead-module.ts",
        "type": "edit",
        "unifiedDiff": "diff --git a/src/dead-module.ts b/src/dead-module.ts
      --- a/src/dead-module.ts
      +++ /dev/null
      @@ -1,2 +0,0 @@
      -export const FOO = "bar";
      -export function hello() {}",
      }
    `);
  });

  it("maps fileChange delete without content to edit detail with /dev/null marker", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "codex-file-delete-no-content",
        status: "completed",
        changes: [
          {
            path: "/tmp/repo/src/dead-module.ts",
            kind: "delete",
          },
        ],
      },
      { cwd: "/tmp/repo" },
    );

    // A delete without content should still produce a meaningful detail.
    expect(expectMapped(item).detail).toMatchInlineSnapshot(`
      {
        "filePath": "src/dead-module.ts",
        "type": "edit",
        "unifiedDiff": "diff --git a/src/dead-module.ts b/src/dead-module.ts
      --- a/src/dead-module.ts
      +++ /dev/null",
      }
    `);
  });
});

describe("multi-file diff budget", () => {
  it("retains a labeled diff for later files when the first diff exceeds the detail limit", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "large-multi-file",
        status: "completed",
        changes: [
          {
            path: "/repo/alpha.txt",
            kind: "modify",
            diff: "@@ -1 +1 @@\n-old\n+" + "a".repeat(14000),
          },
          { path: "/repo/beta.txt", kind: "modify", diff: "@@ -1 +1 @@\n-small\n+large\n" },
        ],
      },
      { cwd: "/repo" },
    );
    expect(item?.detail.type).toBe("edit");
    if (item?.detail.type !== "edit") throw new Error("Expected edit detail");
    expect(item.detail.unifiedDiff).toContain("diff --git a/alpha.txt b/alpha.txt");
    expect(item.detail.unifiedDiff).toContain("diff --git a/beta.txt b/beta.txt");
    expect(item.detail.unifiedDiff).toContain("+large");
    expect(item.detail.unifiedDiff!.length).toBeLessThanOrEqual(12000);
  });
});

describe("multi-file preview metadata", () => {
  it("preserves a path-keyed move destination", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "moved-keyed",
        status: "completed",
        changes: {
          "/repo/old.txt": {
            type: "update",
            move_path: "/repo/new.txt",
            unified_diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
          "/repo/other.txt": { type: "update", unified_diff: "@@ -1 +1 @@\n-before\n+after\n" },
        },
      },
      { cwd: "/repo" },
    );
    expect(item?.detail.type).toBe("edit");
    if (item?.detail.type !== "edit") throw new Error("Expected edit");
    expect(item.detail.unifiedDiff).toContain("diff --git a/old.txt b/new.txt");
    expect(item.detail.unifiedDiff).toContain("+++ b/new.txt");
  });
  it("names the file whose diff is shown when the first entry has no content", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "partial-content",
        status: "completed",
        changes: [
          { path: "/repo/first.txt", kind: "modify" },
          { path: "/repo/second.txt", kind: "modify", diff: "@@ -1 +1 @@\n-old\n+new\n" },
        ],
      },
      { cwd: "/repo" },
    );
    expect(item?.detail).toMatchObject({ type: "edit", filePath: "second.txt" });
  });
  it("keeps whole labels and marks omitted files when many long paths exceed the preview", () => {
    const paths = Array.from(
      { length: 50 },
      (_, index) => `src/${String(index).padStart(2, "0")}-${"x".repeat(108)}.txt`,
    );
    const item = mapCodexToolCallFromThreadItem({
      type: "fileChange",
      id: "many-files",
      status: "completed",
      changes: paths.map((path) => ({ path, kind: "modify", diff: "@@ -1 +1 @@\n-old\n+new\n" })),
    });
    if (item?.detail.type !== "edit") throw new Error("Expected edit");
    const diff = item.detail.unifiedDiff!;
    const headers = diff.split("\n").filter((line) => line.startsWith("diff --git "));
    expect(headers.length).toBeGreaterThan(0);
    const expectedHeaders = paths.map((path) => `diff --git a/${path} b/${path}`);
    expect(expectedHeaders).toEqual(expect.arrayContaining(headers));
    expect(diff).toContain("-old\n+new");
    expect(diff).toContain(`${paths.length - headers.length} more files omitted`);
    expect(diff.length).toBeLessThanOrEqual(12000);
  });
});

describe("large multi-file additions", () => {
  it("bounds a generated addition without throwing before later files are mapped", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "large-addition",
        status: "completed",
        changes: [
          { path: "/repo/generated.txt", kind: { type: "add" }, diff: "x\n".repeat(150000) },
          { path: "/repo/second.txt", kind: { type: "add" }, diff: "second\n" },
        ],
      },
      { cwd: "/repo" },
    );
    if (item?.detail.type !== "edit") throw new Error("Expected edit");
    expect(item.status).toBe("completed");
    expect(item.detail.unifiedDiff).toContain("diff --git a/generated.txt b/generated.txt");
    expect(item.detail.unifiedDiff).toContain("diff --git a/second.txt b/second.txt");
    expect(item.detail.unifiedDiff).toContain("+second");
    expect(item.detail.unifiedDiff!.length).toBeLessThanOrEqual(12000);
  });
});

describe("move-only entries in multi-file previews", () => {
  it("shows a move without manufacturing added file contents from provider metadata", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "move-only",
        status: "completed",
        changes: [
          {
            path: "/repo/old.txt",
            kind: { type: "update", move_path: "/repo/new.txt" },
            diff: "\n\nMoved to: /repo/new.txt",
          },
          { path: "/repo/second.txt", kind: "modify", diff: "@@ -1 +1 @@\n-small\n+large\n" },
        ],
      },
      { cwd: "/repo" },
    );
    if (item?.detail.type !== "edit") throw new Error("Expected edit");
    expect(item.detail.unifiedDiff).toContain("rename from old.txt\nrename to new.txt");
    expect(item.detail.unifiedDiff).toContain("diff --git a/second.txt b/second.txt");
    expect(item.detail.unifiedDiff).not.toContain("+Moved to:");
    expect(item.detail.unifiedDiff).not.toContain("@@ -0,0");
  });
});

describe("single-file move compatibility", () => {
  it("retains the destination outside the multi-file preview path", () => {
    const item = mapCodexToolCallFromThreadItem(
      {
        type: "fileChange",
        id: "single-move",
        status: "completed",
        changes: [
          {
            path: "/repo/old.txt",
            kind: { type: "update", move_path: "/repo/new.txt" },
            diff: "\n\nMoved to: /repo/new.txt",
          },
        ],
      },
      { cwd: "/repo" },
    );
    expect(JSON.stringify(item)).toContain("new.txt");
  });
});

describe("empty additions in multi-file previews", () => {
  it.each(["inProgress", "completed"])(
    "keeps an empty created file when the patch is %s",
    (status) => {
      const item = mapCodexToolCallFromThreadItem(
        {
          type: "fileChange",
          id: "empty-addition",
          status,
          changes: [
            { path: "/repo/empty.txt", kind: { type: "add" }, diff: "" },
            { path: "/repo/second.txt", kind: "modify", diff: "@@ -1 +1 @@\n-old\n+new\n" },
          ],
        },
        { cwd: "/repo" },
      );
      if (item?.detail.type !== "edit") throw new Error("Expected edit");
      expect(item.detail.unifiedDiff).toContain(
        "diff --git a/empty.txt b/empty.txt\n--- /dev/null\n+++ b/empty.txt",
      );
      expect(item.detail.unifiedDiff).toContain("diff --git a/second.txt b/second.txt");
    },
  );
});

describe("structural validation and patch helper edge cases", () => {
  it("rejects malformed thread items identically to strict schema parsing", () => {
    const invalidItems: unknown[] = [
      null,
      undefined,
      "not-an-object",
      [],
      { type: "commandExecution", id: "" },
      { type: "commandExecution", id: "cmd-1", exitCode: Number.NaN },
      { type: "commandExecution", id: "cmd-2", exitCode: Number.POSITIVE_INFINITY },
      { type: "commandExecution", id: "cmd-3", command: ["echo", 123] },
      { type: "commandExecution", id: "cmd-4", aggregatedOutput: 42 },
      { type: "mcpToolCall", id: "mcp-1", tool: "" },
      { type: "mcpToolCall", id: "mcp-2", tool: "ping", server: 123 },
      { type: "webSearch", id: "ws-1", query: 99 },
      { type: "collabAgentToolCall", id: "ca-1", receiverThreadIds: ["a", 1] },
      { type: "collabAgentToolCall", id: "ca-2", agentsStates: ["not-record"] },
      {
        type: "subAgentActivity",
        id: "sa-1",
        kind: "unknown",
        agentThreadId: "t1",
        agentPath: "/root/a",
      },
      {
        type: "subAgentActivity",
        id: "sa-2",
        kind: "started",
        agentThreadId: "",
        agentPath: "/root/a",
      },
      { type: "unknownType", id: "u-1" },
    ];

    for (const item of invalidItems) {
      expect(mapCodexToolCallFromThreadItem(item)).toBeNull();
    }
  });

  it("rejects malformed envelopes", () => {
    expect(mapCodexToolCallEnvelope(null as unknown as { name: string })).toBeNull();
    expect(mapCodexToolCallEnvelope({ callId: "c1", name: "" })).toBeNull();
    expect(mapCodexToolCallEnvelope({ callId: "c1", name: "   " })).toBeNull();
    expect(mapCodexToolCallEnvelope({ callId: "   ", name: "shell" })).toBeNull();
    expect(mapCodexToolCallEnvelope({ callId: null, name: "shell" })).toBeNull();
  });

  it("handles Codex apply_patch detection, primary path extraction, and unified diff conversion edge cases", () => {
    expect(looksLikeCodexApplyPatch("")).toBe(false);
    expect(looksLikeCodexApplyPatch("   \n\t  ")).toBe(false);
    expect(looksLikeCodexApplyPatch("  *** Begin Patch\n*** End Patch")).toBe(true);
    expect(looksLikeCodexApplyPatch("preamble\r\n  *** Update File: src/a.ts\r\n")).toBe(true);
    expect(looksLikeCodexApplyPatch("*** Add File:")).toBe(true);
    expect(looksLikeCodexApplyPatch("plain text without directives")).toBe(false);

    expect(extractPatchPrimaryFilePath("*** Add File:   \r\n*** Update File: src/b.ts\r\n")).toBe(
      "src/b.ts",
    );
    expect(extractPatchPrimaryFilePath("no directive here")).toBeUndefined();

    const mixedPatch = [
      "*** Begin Patch\r",
      "*** Add File: 'src/new.ts'\r",
      "+const a = 1;\r",
      "*** End of File\r",
      "*** Update File: src/old.ts",
      "*** Move to: src/moved.ts",
      "@@ -1,2 +1,2 @@",
      " *** context with stars",
      "-old",
      "+new",
      "\\ No newline at end of file",
      "*** Delete File: src/gone.ts",
      "-bye",
      "*** End Patch",
    ].join("\n");

    expect(codexApplyPatchToUnifiedDiff(mixedPatch)).toBe(
      [
        "diff --git a/src/new.ts b/src/new.ts",
        "--- /dev/null",
        "+++ b/src/new.ts",
        "+const a = 1;",
        "",
        "diff --git a/src/old.ts b/src/old.ts",
        "--- a/src/old.ts",
        "+++ b/src/old.ts",
        "@@ -1,2 +1,2 @@",
        " *** context with stars",
        "-old",
        "+new",
        "\\ No newline at end of file",
        "",
        "diff --git a/src/gone.ts b/src/gone.ts",
        "--- a/src/gone.ts",
        "+++ /dev/null",
        "-bye",
      ].join("\n"),
    );

    const noDiffText = "*** Begin Patch\n*** End Patch";
    expect(codexApplyPatchToUnifiedDiff(noDiffText)).toBe(noDiffText);
  });

  it("handles contentToDeletionDiff for empty, LF, CRLF, and trailing newline edge cases", () => {
    expect(contentToDeletionDiff("a.txt", "")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null",
    );
    expect(contentToDeletionDiff("a.txt", "\n")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-",
    );
    expect(contentToDeletionDiff("a.txt", "\r\n")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-",
    );
    expect(contentToDeletionDiff("a.txt", "one\ntwo\n")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two",
    );
    expect(contentToDeletionDiff("a.txt", "one\r\ntwo\r\n")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two",
    );
    expect(contentToDeletionDiff("a.txt", "one\n\n")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-",
    );
    expect(contentToDeletionDiff("a.txt", "lone-cr\r")).toBe(
      "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-lone-cr\r",
    );
  });
});
