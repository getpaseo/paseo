import type { ToolCallDetail } from "../../agent-sdk-types.js";
import { stripCwdPrefix } from "@getpaseo/protocol/path-utils";
import {
  parseToolEditInput,
  parseToolEditOutput,
  parseToolReadInput,
  parseToolReadOutputWithPath,
  parseToolSearchInput,
  parseToolShellInput,
  parseToolShellOutput,
  parseToolWriteInput,
  parseToolWriteOutput,
  toEditToolDetail,
  toReadToolDetail,
  toSearchToolDetail,
  toShellToolDetail,
  toWriteToolDetail,
} from "../tool-call-detail-primitives.js";

export interface CodexToolDetailContext {
  cwd?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeCodexFilePath(
  filePath: string,
  cwd: string | null | undefined,
): string | undefined {
  if (!filePath) {
    return undefined;
  }

  if (typeof cwd === "string" && cwd.length > 0) {
    return stripCwdPrefix(filePath, cwd);
  }
  return filePath;
}

function pathOptionsForCwd(
  cwd: string | null,
): { normalizePath: (filePath: string) => string | undefined } | undefined {
  if (cwd === null || cwd.length === 0) {
    return undefined;
  }
  return { normalizePath: (filePath) => normalizeCodexFilePath(filePath, cwd) };
}

function deriveCodexShellDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolShellInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolShellOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toShellToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "shell", command: "" } : undefined;
}

function deriveCodexReadDetail(
  input: unknown,
  output: unknown,
  cwd: string | null,
): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolReadInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : (parseToolReadOutputWithPath(output) ?? null);
    const detail = toReadToolDetail(parsedInput, parsedOutput, pathOptionsForCwd(cwd));
    if (detail) {
      return detail;
    }
  }
  return output === null ? { type: "read", filePath: "" } : undefined;
}

function deriveCodexWriteDetail(
  input: unknown,
  output: unknown,
  cwd: string | null,
): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolWriteInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolWriteOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toWriteToolDetail(parsedInput, parsedOutput, pathOptionsForCwd(cwd));
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "write", filePath: "" } : undefined;
}

function deriveCodexEditDetail(
  input: unknown,
  output: unknown,
  cwd: string | null,
): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolEditInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : (parseToolEditOutput(output) ?? null);
    const detail = toEditToolDetail(parsedInput, parsedOutput, pathOptionsForCwd(cwd));
    if (detail) {
      return detail;
    }
  }
  return output === null ? { type: "edit", filePath: "" } : undefined;
}

function deriveCodexSearchDetail(
  input: unknown,
  output: unknown,
  toolName: "search" | "web_search",
): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const detail = toSearchToolDetail({ input: parsedInput, toolName });
    if (detail) {
      return detail;
    }
  }
  return output === null ? { type: "search", query: "", toolName } : undefined;
}

function deriveCodexSpeakDetail(input: unknown): ToolCallDetail | undefined {
  let rawText: string | undefined;
  if (typeof input === "string") {
    rawText = input;
  } else if (isRecord(input) && typeof input.text === "string") {
    rawText = input.text;
  } else {
    return undefined;
  }
  const text = rawText.trim();
  if (!text) {
    return undefined;
  }
  return {
    type: "unknown",
    input: text,
    output: null,
  };
}

function deriveKnownCodexToolDetail(
  name: string,
  input: unknown,
  output: unknown,
  cwd: string | null,
): ToolCallDetail | undefined {
  switch (name) {
    case "Bash":
    case "shell":
    case "bash":
    case "exec":
    case "exec_command":
    case "command":
      return deriveCodexShellDetail(input, output);
    case "read":
    case "read_file":
      return deriveCodexReadDetail(input, output, cwd);
    case "write":
    case "write_file":
    case "create_file":
      return deriveCodexWriteDetail(input, output, cwd);
    case "edit":
    case "apply_patch":
    case "apply_diff":
      return deriveCodexEditDetail(input, output, cwd);
    case "search":
      return deriveCodexSearchDetail(input, output, "search");
    case "web_search":
      return deriveCodexSearchDetail(input, output, "web_search");
    case "speak":
      return deriveCodexSpeakDetail(input);
    default:
      return undefined;
  }
}

export function deriveCodexToolDetail(params: {
  name: string;
  input: unknown;
  output: unknown;
  cwd?: string | null;
}): ToolCallDetail {
  const normalizedInput = params.input ?? null;
  const normalizedOutput = params.output ?? null;
  const normalizedCwd = params.cwd ?? null;

  if (
    typeof params.name !== "string" ||
    params.name.length === 0 ||
    (normalizedCwd !== null && typeof normalizedCwd !== "string")
  ) {
    return {
      type: "unknown",
      input: normalizedInput,
      output: normalizedOutput,
    };
  }

  const detail = deriveKnownCodexToolDetail(
    params.name,
    normalizedInput,
    normalizedOutput,
    normalizedCwd,
  );
  if (detail) {
    return detail;
  }

  return {
    type: "unknown",
    input: normalizedInput,
    output: normalizedOutput,
  };
}
