import { describe, expect, test } from "vitest";

import type { OmpRuntimeEvent } from "./rpc-types.js";
import {
  buildOmpRpcUiPermissionResponse,
  classifyOmpRpcUiPermissionRequest,
} from "./rpc-ui-permission-mapper.js";

type ExtensionUiRequestEvent = Extract<OmpRuntimeEvent, { type: "extension_ui_request" }>;

const RPC_UI_CASES: ExtensionUiRequestEvent[] = [
  { type: "extension_ui_request", id: "widget", method: "setWidget", widgetKey: "status" },
  { type: "extension_ui_request", id: "notify", method: "notify", message: "done" },
  {
    type: "extension_ui_request",
    id: "bash",
    method: "select",
    title: "Allow tool: bash\nCommand: echo rpc-ui-hi",
    options: ["Approve", "Deny"],
  },
  {
    type: "extension_ui_request",
    id: "edit",
    method: "select",
    title: "Allow tool: edit\nFile: fixture.txt",
    options: ["Approve", "Deny"],
  },
  {
    type: "extension_ui_request",
    id: "write",
    method: "select",
    title: "Allow tool: write\nPath: created.txt\nContent:\nhello write",
    options: ["Approve", "Deny"],
  },
];

function toolApproval(id: string) {
  const event = RPC_UI_CASES.find((candidate) => candidate.id === id);
  if (!event) throw new Error(`Missing RPC-UI case ${id}`);
  const classification = classifyOmpRpcUiPermissionRequest(event);
  if (classification.kind !== "tool") throw new Error(`Expected ${id} to be a tool approval`);
  return classification.request;
}

describe("OMP rpc-ui permission mapper", () => {
  test("classifies tool approvals and passes through unrelated UI requests", () => {
    expect(
      RPC_UI_CASES.map((event) => {
        const classification = classifyOmpRpcUiPermissionRequest(event);
        return [event.id, classification.kind];
      }),
    ).toEqual([
      ["widget", "passthrough"],
      ["notify", "passthrough"],
      ["bash", "tool"],
      ["edit", "tool"],
      ["write", "tool"],
    ]);
  });

  test("maps tool approvals to renderable permissions", () => {
    expect([toolApproval("bash"), toolApproval("edit"), toolApproval("write")]).toEqual([
      expect.objectContaining({
        id: "bash",
        provider: "omp",
        name: "bash",
        kind: "tool",
        detail: { type: "shell", command: "echo rpc-ui-hi" },
        metadata: expect.objectContaining({
          toolName: "bash",
          toolArgs: { command: "echo rpc-ui-hi" },
          approveValue: "Approve",
          denyValue: "Deny",
        }),
      }),
      expect.objectContaining({
        id: "edit",
        provider: "omp",
        name: "edit",
        kind: "tool",
        detail: { type: "edit", filePath: "fixture.txt" },
        metadata: expect.objectContaining({ toolName: "edit", toolArgs: { path: "fixture.txt" } }),
      }),
      expect.objectContaining({
        id: "write",
        provider: "omp",
        name: "write",
        kind: "tool",
        detail: { type: "write", filePath: "created.txt", content: "hello write" },
        metadata: expect.objectContaining({
          toolName: "write",
          toolArgs: { path: "created.txt", content: "hello write" },
        }),
      }),
    ]);
  });

  test("preserves destructive multiline CRLF bash commands exactly", () => {
    const title = "Allow tool: bash\r\nCommand: printf first\r\n\r\n  rm -rf /tmp/example\r\n";
    const classification = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "multiline-bash",
      method: "select",
      title,
      options: ["Approve", "Deny"],
    });
    if (classification.kind !== "tool") throw new Error("Expected multiline bash approval");

    expect(classification.request.detail).toEqual({
      type: "shell",
      command: "printf first\r\n\r\n  rm -rf /tmp/example\r\n",
    });
    expect(classification.request.metadata?.toolArgs).toEqual({
      command: "printf first\r\n\r\n  rm -rf /tmp/example\r\n",
    });
  });

  test("maps approvals of tools it has no parser for, such as OMP's own MCP tools", () => {
    // OMP's approval prompt for any tool outside bash/edit/write: the arguments follow the tool name.
    const classification = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "omp-mcp",
      method: "select",
      title: 'Allow tool: mcp__deploy_rw_start\nArguments:\n{\n  "STATE": "base"\n}',
      options: ["Approve", "Approve mcp__deploy_rw_start for this session", "Deny"],
    });
    if (classification.kind !== "tool")
      throw new Error("Expected an unparsed tool to map as a tool");
    expect(classification.request).toMatchObject({
      kind: "tool",
      name: "mcp__deploy_rw_start",
      title: "Allow tool: mcp__deploy_rw_start",
      description: 'Arguments:\n{\n  "STATE": "base"\n}',
    });
    expect(classification.request.mcp).toBeUndefined();
    expect(buildOmpRpcUiPermissionResponse(classification.request, { behavior: "allow" })).toEqual({
      value: "Approve",
    });
    expect(buildOmpRpcUiPermissionResponse(classification.request, { behavior: "deny" })).toEqual({
      value: "Deny",
    });

    const bodyless = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "bodyless-tool",
      method: "select",
      title: "Allow tool: read",
      options: ["Approve", "Deny"],
    });
    if (bodyless.kind !== "tool") throw new Error("Expected bodyless tool to map as a tool");
    expect(bodyless.request).toMatchObject({
      kind: "tool",
      name: "read",
      title: "Allow tool: read",
    });
    expect(bodyless.request.description).toBeUndefined();
    expect(bodyless.request.detail).toBeUndefined();

    const unstructuredWrite = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "unstructured-write",
      method: "select",
      title: "Allow tool: write\nPath: a.ts",
      options: ["Approve", "Deny"],
    });
    if (unstructuredWrite.kind !== "tool") {
      throw new Error("Expected write approval without Content to fall back as a tool");
    }
    expect(unstructuredWrite.request).toMatchObject({
      kind: "tool",
      name: "write",
      title: "Allow tool: write",
      description: "Path: a.ts",
    });
    expect(unstructuredWrite.request.detail).toBeUndefined();
  });

  test("rejects approval lookalikes", () => {
    expect(
      classifyOmpRpcUiPermissionRequest({
        type: "extension_ui_request",
        id: "not-tool",
        method: "select",
        title: "Allow tool: bash\nCommand: echo hi",
        options: ["Yes", "No"],
      }),
    ).toEqual({ kind: "passthrough" });
    expect(
      classifyOmpRpcUiPermissionRequest({
        type: "extension_ui_request",
        id: "unknown-tool",
        method: "select",
        title: "Allow tool: custom_tool\nReason: needs approval",
        options: ["Approve", "Edit", "Deny"],
      }),
    ).toEqual({ kind: "passthrough" });
    expect(
      classifyOmpRpcUiPermissionRequest({
        type: "extension_ui_request",
        id: "no-tool-name",
        method: "select",
        title: "Allow tool: \nReason: needs approval",
        options: ["Approve", "Deny"],
      }),
    ).toEqual({ kind: "passthrough" });
    expect(
      classifyOmpRpcUiPermissionRequest({
        type: "extension_ui_request",
        id: "sentence-tool-name",
        method: "select",
        title: "Allow tool: delete everything?\nAre you sure?",
        options: ["Approve", "Deny"],
      }),
    ).toEqual({ kind: "passthrough" });
    for (const method of ["confirm", "input", "editor"] as const) {
      expect(
        classifyOmpRpcUiPermissionRequest({
          type: "extension_ui_request",
          id: `non-select-${method}`,
          method,
          title: "Allow tool: eval\nCode:\n1 + 1",
          options: ["Approve", "Deny"],
        }),
      ).toEqual({ kind: "passthrough" });
    }
  });

  test("maps approvals that offer session and grant choices beside the one-call approval", () => {
    const session = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "session-write",
      method: "select",
      title: "Allow tool: write\nPath: cap.txt\nContent:\nhello",
      options: ["Approve", "Approve write for this session", "Deny"],
    });
    if (session.kind !== "tool") throw new Error("Expected session approval to map as a tool");
    expect(
      session.request.actions?.map((action) => [action.id, action.label, action.behavior]),
    ).toEqual([
      ["deny", "Deny", "deny"],
      ["approve", "Approve", "allow"],
      ["approve-option-0", "Approve write for this session", "allow"],
    ]);
    expect(buildOmpRpcUiPermissionResponse(session.request, { behavior: "allow" })).toEqual({
      value: "Approve",
    });
    expect(
      buildOmpRpcUiPermissionResponse(session.request, {
        behavior: "allow",
        selectedActionId: "approve-option-0",
      }),
    ).toEqual({ value: "Approve write for this session" });
    expect(
      buildOmpRpcUiPermissionResponse(session.request, {
        behavior: "deny",
        selectedActionId: "approve-option-0",
      }),
    ).toEqual({ value: "Deny" });

    const grants = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "grant-edit",
      method: "select",
      title: "Allow tool: edit\nFile: src/a.ts",
      options: ["Approve File", "Always Approve File", "Approve Once", "Deny"],
    });
    if (grants.kind !== "tool") throw new Error("Expected grant approval to map as a tool");
    expect(buildOmpRpcUiPermissionResponse(grants.request, { behavior: "allow" })).toEqual({
      value: "Approve Once",
    });
    expect(
      buildOmpRpcUiPermissionResponse(grants.request, {
        behavior: "allow",
        selectedActionId: "approve-option-1",
      }),
    ).toEqual({ value: "Always Approve File" });
  });

  test("allows one call when a grant is labeled Approve beside Approve Once", () => {
    // OMP names the one-call choice "Approve Once" whenever it offers grants. A grant for a
    // target that is not a file is then labeled "Approve", which remembers more than one call.
    const grants = classifyOmpRpcUiPermissionRequest({
      type: "extension_ui_request",
      id: "grant-target",
      method: "select",
      title: "Allow tool: edit\nFile: src/a.ts",
      options: ["Approve", "Always Approve", "Approve Once", "Deny"],
    });
    if (grants.kind !== "tool") throw new Error("Expected grant approval to map as a tool");
    expect(buildOmpRpcUiPermissionResponse(grants.request, { behavior: "allow" })).toEqual({
      value: "Approve Once",
    });
  });

  test("passes through selects whose extra choices are not approvals", () => {
    expect(
      classifyOmpRpcUiPermissionRequest({
        type: "extension_ui_request",
        id: "odd-choice",
        method: "select",
        title: "Allow tool: bash\nCommand: echo hi",
        options: ["Approve", "Edit command", "Deny"],
      }),
    ).toEqual({ kind: "passthrough" });
    expect(
      classifyOmpRpcUiPermissionRequest({
        type: "extension_ui_request",
        id: "deny-first",
        method: "select",
        title: "Allow tool: bash\nCommand: echo hi",
        options: ["Deny", "Approve"],
      }),
    ).toEqual({ kind: "passthrough" });
  });

  test("maps an approval for a bridged MCP tool with its MCP identity", () => {
    const mcp = { server: "test_mcp", tool: "echo_ping" };
    const event: ExtensionUiRequestEvent = {
      type: "extension_ui_request",
      id: "mcp",
      method: "select",
      title: "Allow tool: mcp_test_mcp__echo_ping_219decd1e1b5",
      options: ["Approve", "Deny"],
    };

    const classification = classifyOmpRpcUiPermissionRequest(event, {
      bridgedTool: (name) => (name === "mcp_test_mcp__echo_ping_219decd1e1b5" ? mcp : undefined),
    });

    if (classification.kind !== "tool") throw new Error("Expected a tool approval");
    expect(classification.request).toMatchObject({
      kind: "tool",
      name: "test_mcp / echo_ping",
      title: "Allow tool: test_mcp / echo_ping",
      mcp,
    });
    expect(buildOmpRpcUiPermissionResponse(classification.request, { behavior: "allow" })).toEqual({
      value: "Approve",
    });
    // Without the bridge it is still a tool approval, under OMP's own name and without an MCP identity.
    const unbridged = classifyOmpRpcUiPermissionRequest(event);
    if (unbridged.kind !== "tool") throw new Error("Expected an unbridged tool approval");
    expect(unbridged.request.name).toBe("mcp_test_mcp__echo_ping_219decd1e1b5");
    expect(unbridged.request.mcp).toBeUndefined();
  });

  test("responds to tool approvals with exact select values", () => {
    const request = toolApproval("bash");

    expect(buildOmpRpcUiPermissionResponse(request, { behavior: "allow" })).toEqual({
      value: "Approve",
    });
    expect(
      buildOmpRpcUiPermissionResponse(request, {
        behavior: "allow",
        selectedActionId: "allow_always",
      }),
    ).toEqual({ value: "Approve" });
    expect(buildOmpRpcUiPermissionResponse(request, { behavior: "deny", message: "no" })).toEqual({
      value: "Deny",
    });
  });
});
