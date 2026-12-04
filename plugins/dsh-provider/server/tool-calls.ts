import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";

type ToolValue = AcpToolCallSnapshot["input"];

function isRecord(value: ToolValue | undefined): value is { [key: string]: ToolValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: ToolValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: ToolValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function resultText({ content, output }: AcpToolCallSnapshot): string | undefined {
  if (Array.isArray(content)) {
    const text = content.flatMap((block) =>
      isRecord(block) &&
      block.type === "content" &&
      isRecord(block.content) &&
      block.content.type === "text" &&
      typeof block.content.text === "string"
        ? [block.content.text]
        : [],
    );
    if (text.length > 0) return text.join("\n");
  }
  return readText(output);
}

function webSearchQuery(input: Record<string, ToolValue>): string | undefined {
  const queries = input.queries;
  if (Array.isArray(queries) && queries.every((value) => typeof value === "string")) {
    const combined = queries.join(", ");
    if (combined) return combined;
  }
  return readText(input.query);
}

function toolDetail(toolCall: AcpToolCallSnapshot): ProviderToolCallDetail | undefined {
  const { input } = toolCall;
  if (!isRecord(input)) return undefined;

  const toolName = toolCall.name ?? toolCall.title;
  switch (toolName) {
    case "bash":
    case "pwsh": {
      const command = readText(input.command);
      if (command) return { type: "shell", command, output: resultText(toolCall) };
      return undefined;
    }
    case "read": {
      const filePath = readText(input.file_path);
      if (filePath) {
        return {
          type: "read",
          filePath,
          offset: readNumber(input.offset),
          limit: readNumber(input.limit),
          content: resultText(toolCall),
        };
      }
      return undefined;
    }
    case "write": {
      const filePath = readText(input.file_path);
      if (filePath) return { type: "write", filePath, content: readText(input.content) };
      return undefined;
    }
    case "edit": {
      const filePath = readText(input.file_path);
      if (filePath) {
        return {
          type: "edit",
          filePath,
          oldString: readText(input.old_string),
          newString: readText(input.new_string),
        };
      }
      return undefined;
    }
    case "grep":
    case "glob": {
      const query = readText(input.pattern);
      if (query) return { type: "search", toolName, query, content: resultText(toolCall) };
      return undefined;
    }
    case "web_search": {
      const query = webSearchQuery(input);
      if (query)
        return { type: "search", toolName: "web_search", query, content: resultText(toolCall) };
      return undefined;
    }
    case "web_fetch": {
      const url = readText(input.url);
      if (url)
        return { type: "fetch", url, prompt: readText(input.prompt), result: resultText(toolCall) };
      return undefined;
    }
    default:
      return undefined;
  }
}

export const dshToolCalls: AcpTransformer = {
  toolCall(toolCall) {
    if (toolCall.detail) return toolCall;
    // DSH presents its built-ins as generic ACP calls and puts the tool name in the title.
    const detail = toolDetail(toolCall);
    return detail ? { ...toolCall, detail } : toolCall;
  },
};
