import {
  parseMcpToolName,
  type AcpToolCallSnapshot,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const wrappedMcpInput = z.object({
  ServerName: z.string().min(1),
  ToolName: z.string().min(1),
  Arguments: z.json().optional(),
});
const shellInput = z.object({ CommandLine: z.string() });
const shellOutput = z.object({
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
});
const fileRead = z.object({
  Path: z.string().optional(),
  StartLine: z.int().positive().optional(),
  EndLine: z.int().positive().optional(),
});
const fileWrite = z.object({ Path: z.string(), Content: z.string().optional() });
const webSearch = z.object({ query: z.string() });

// agy prefixes finished commands with an exit status and, since 1.5.15, timestamps.
const commandResultHeader =
  /^(?:Created At: [^\n]*\n)?(?:Completed At: [^\n]*\n)?Command exited with code -?\d+\.\n\n(?:Command output:\n|No output from the command\.$)/;

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (call, context) => {
  if (call.name === "call_mcp_tool") {
    const wrapped = wrappedMcpInput.safeParse(call.input).data;
    if (wrapped) return mapWrappedMcpCall(call, wrapped);
  }
  if (call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, call.name, context.mcpServerNames ?? []);
  }
  const detail = mapNativeDetail(call);
  return detail ? { ...call, detail } : call;
};

function mapShellDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const input = shellInput.safeParse(call.input).data;
  if (!input) return undefined;
  const result = shellOutput.safeParse(call.output).data;
  const output = result?.output?.replace(/\r\n/g, "\n");
  const exitCode = result?.exit_code;
  // Older apps show the status from output. Only mark a header that the app can replace.
  const header = output != null && exitCode != null ? commandResultHeader.exec(output) : null;
  return {
    type: "shell",
    command: input.CommandLine,
    output,
    ...(header && { outputHeaderLength: header[0].length }),
    exitCode,
  };
}

function mapNativeDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  switch (call.name) {
    case "run_command": {
      const detail = mapShellDetail(call);
      if (detail) return detail;
      break;
    }
    case "write_file": {
      const input = fileWrite.safeParse(call.input).data;
      if (input) return { type: "write", filePath: input.Path, content: input.Content };
      break;
    }
    case "search_web": {
      const input = webSearch.safeParse(call.input).data;
      if (input) return { type: "search", toolName: "web_search", query: input.query };
      break;
    }
  }
  if (call.kind !== "read") return undefined;
  const input = fileRead.safeParse(call.input).data;
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const { StartLine: offset, EndLine: end } = input ?? {};
  return {
    type: "read",
    filePath,
    offset,
    limit:
      offset !== undefined && end !== undefined && end >= offset ? end - offset + 1 : undefined,
  };
}

function mapWrappedMcpCall(
  call: AcpToolCallSnapshot,
  wrapped: z.infer<typeof wrappedMcpInput>,
): AcpToolCallSnapshot {
  const mcp = { server: wrapped.ServerName, tool: wrapped.ToolName };
  return {
    ...call,
    name: `${mcp.server}.${mcp.tool}`,
    mcp,
    detail: { type: "unknown", input: wrapped.Arguments ?? null, output: call.output },
  };
}

function mapMcpCall(
  call: AcpToolCallSnapshot,
  wireName: string,
  serverNames: readonly string[],
): AcpToolCallSnapshot {
  // Paseo's own server can also appear when replaying with MCP disabled.
  const mcp = parseMcpToolName(wireName, [...serverNames, "paseo"]);
  let input = call.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    input = args;
  }
  return {
    ...call,
    name: mcp ? `${mcp.server}.${mcp.tool}` : wireName,
    mcp,
    detail: { type: "unknown", input, output: call.output },
  };
}
