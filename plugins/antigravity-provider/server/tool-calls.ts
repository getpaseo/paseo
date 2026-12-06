import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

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

function mapMcpCall(
  call: AcpToolCallSnapshot,
  wireName: string,
  serverNames: readonly string[],
): AcpToolCallSnapshot {
  const qualifiedName = wireName.slice("mcp_".length);
  // The wire uses the same separator inside names and between the server and tool.
  // Paseo's own server can also appear when replaying with MCP disabled.
  const matchingServers = [...new Set([...serverNames, "paseo"])].filter((name) =>
    qualifiedName.startsWith(`${name}_`),
  );
  const server = matchingServers.length === 1 ? matchingServers[0] : undefined;
  let input = call.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    input = args;
  }
  return {
    ...call,
    name: server ? `${server}.${qualifiedName.slice(server.length + 1)}` : wireName,
    detail: { type: "unknown", input, output: call.output },
  };
}
