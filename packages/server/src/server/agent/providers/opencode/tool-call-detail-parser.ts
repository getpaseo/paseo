import type { ToolCallDetail } from "../../agent-sdk-types.js";
import { nonEmptyString, truncateDiffText } from "../tool-call-mapper-utils.js";
import {
  type ParsedToolEditInput,
  type ParsedToolEditOutput,
  type ParsedToolGrepOutput,
  type ParsedToolSearchInput,
  parseToolEditInput,
  parseToolEditOutput,
  parseToolGlobOutput,
  parseToolGrepOutput,
  parseToolReadInput,
  parseToolReadOutput,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function normalizeSubAgentText(value: unknown): string | undefined {
  return nonEmptyString(value)?.trim().replace(/\s+/g, " ");
}

function readOutputText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return nonEmptyString(value.trim());
  }
  if (!isRecord(value)) {
    return undefined;
  }

  const directText =
    readOutputText(value.output) ??
    readOutputText(value.text) ??
    readOutputText(value.content) ??
    readOutputText(value.result);
  if (directText) {
    return directText;
  }

  return undefined;
}

function parseApplyPatchDirective(
  line: string,
): { kind: "add" | "update" | "delete"; path: string } | null {
  const trimmed = line.trim();
  if (trimmed.startsWith("*** Add File:")) {
    return { kind: "add", path: trimmed.replace("*** Add File:", "").trim() };
  }
  if (trimmed.startsWith("*** Update File:")) {
    return { kind: "update", path: trimmed.replace("*** Update File:", "").trim() };
  }
  if (trimmed.startsWith("*** Delete File:")) {
    return { kind: "delete", path: trimmed.replace("*** Delete File:", "").trim() };
  }
  return null;
}

function extractApplyPatchPrimaryFilePath(patchText: string): string | undefined {
  for (const line of patchText.split(/\r?\n/)) {
    const directive = parseApplyPatchDirective(line);
    if (directive?.path) {
      return directive.path;
    }
  }
  return undefined;
}

function normalizeDiffHeaderPath(rawPath: string): string {
  return rawPath.trim().replace(/^["']+|["']+$/g, "");
}

function applyPatchToUnifiedDiff(patchText: string): string {
  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];
  let sawDiffContent = false;

  for (const line of lines) {
    const directive = parseApplyPatchDirective(line);
    if (directive) {
      const filePath = normalizeDiffHeaderPath(directive.path);
      if (filePath.length > 0) {
        if (output.length > 0 && output[output.length - 1] !== "") {
          output.push("");
        }
        const left = directive.kind === "add" ? "/dev/null" : `a/${filePath}`;
        const right = directive.kind === "delete" ? "/dev/null" : `b/${filePath}`;
        output.push(`diff --git a/${filePath} b/${filePath}`);
        output.push(`--- ${left}`);
        output.push(`+++ ${right}`);
        sawDiffContent = true;
      }
      continue;
    }

    const trimmed = line.trim();
    if (
      trimmed === "*** Begin Patch" ||
      trimmed === "*** End Patch" ||
      trimmed === "*** End of File" ||
      trimmed.startsWith("*** Move to:")
    ) {
      continue;
    }

    if (
      line.startsWith("@@") ||
      line.startsWith("+") ||
      line.startsWith("-") ||
      line.startsWith(" ") ||
      line.startsWith("\\ No newline at end of file")
    ) {
      output.push(line);
      sawDiffContent = true;
    }
  }

  if (!sawDiffContent) {
    return patchText;
  }

  const normalized = output.join("\n").trim();
  return normalized.length > 0 ? normalized : patchText;
}

function parseOpencodeApplyPatchTextInput(value: unknown): ParsedToolEditInput | undefined {
  if (!isRecord(value) || typeof value.patchText !== "string") {
    return undefined;
  }
  const filePath = extractApplyPatchPrimaryFilePath(value.patchText);
  return {
    filePath: filePath ?? "",
    oldString: undefined,
    newString: undefined,
    unifiedDiff: truncateDiffText(applyPatchToUnifiedDiff(value.patchText)),
  };
}

function parseOpencodeGrepOutput(value: unknown): ParsedToolGrepOutput | undefined {
  if (typeof value === "string") {
    return { numFiles: 0, filenames: [], content: value };
  }
  return parseToolGrepOutput(value);
}

// OpenCode clients get only the text the model reads, and its layout differs by OpenCode version and
// search service. Page text in it can contain linked headings of its own, so it is kept as printed
// instead of being read back into `webResults`.
function toOpencodeWebSearchDetail(
  input: ParsedToolSearchInput | null,
  output: unknown,
): ToolCallDetail | undefined {
  return toSearchToolDetail({ input, output: readOutputText(output), toolName: "web_search" });
}

function extractOpenCodeTaskSessionId(value: unknown): string | undefined {
  const text = readOutputText(value);
  if (text) {
    const match = text.match(/\btask_id:\s*(ses_[A-Za-z0-9]+)/i);
    if (match?.[1]) {
      return match[1];
    }
  }
  if (!isRecord(value)) {
    return undefined;
  }

  return (
    normalizeSubAgentText(value.task_id) ??
    normalizeSubAgentText(value.taskId) ??
    normalizeSubAgentText(value.sessionID) ??
    normalizeSubAgentText(value.sessionId) ??
    extractOpenCodeTaskSessionId(value.output) ??
    extractOpenCodeTaskSessionId(value.text) ??
    extractOpenCodeTaskSessionId(value.content) ??
    extractOpenCodeTaskSessionId(value.result)
  );
}

function deriveOpencodeTaskDetail(
  input: unknown,
  output: unknown,
  metadata: Record<string, unknown> | undefined,
): ToolCallDetail | null {
  if (!isRecord(input)) {
    return null;
  }

  const subAgentType = normalizeSubAgentText(input.subagent_type ?? input.subAgentType);
  const description = normalizeSubAgentText(input.description);
  if (!subAgentType && !description) {
    return null;
  }

  const childSessionId =
    normalizeSubAgentText(metadata?.sessionId) ?? extractOpenCodeTaskSessionId(output);
  return {
    type: "sub_agent",
    ...(subAgentType ? { subAgentType } : {}),
    ...(description ? { description } : {}),
    ...(childSessionId ? { childSessionId } : {}),
    // COMPAT(subagent-log): remove after 2027-04-30.
    log: "",
    actions: [],
  };
}

function toOpencodeEditInput(value: {
  filePath: string;
  oldString?: string;
  newString?: string;
}): ParsedToolEditInput {
  return {
    filePath: value.filePath,
    oldString: nonEmptyString(value.oldString),
    newString: nonEmptyString(value.newString),
    unifiedDiff: undefined,
  };
}

function parseOpencodeEditInput(value: unknown): ParsedToolEditInput | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    typeof value.filePath === "string" &&
    isOptionalString(value.oldString) &&
    isOptionalString(value.newString)
  ) {
    return toOpencodeEditInput({
      filePath: value.filePath,
      oldString: value.oldString,
      newString: value.newString,
    });
  }
  // OpenCode v2's edit tool names the file `path`.
  if (
    typeof value.path === "string" &&
    typeof value.oldString === "string" &&
    typeof value.newString === "string"
  ) {
    return toOpencodeEditInput({
      filePath: value.path,
      oldString: value.oldString,
      newString: value.newString,
    });
  }
  return parseToolEditInput(value);
}

function parseOpencodeEditOutput(value: unknown): ParsedToolEditOutput | null | undefined {
  if (typeof value === "string") {
    return null;
  }
  return parseToolEditOutput(value);
}

function deriveOpencodeShellDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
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

function deriveOpencodeReadDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolReadInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput =
      output === null || output === undefined ? null : (parseToolReadOutput(output) ?? null);
    const detail = toReadToolDetail(parsedInput, parsedOutput);
    if (detail) {
      return detail;
    }
  }
  return output === null || output === undefined ? { type: "read", filePath: "" } : undefined;
}

function deriveOpencodeWriteDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolWriteInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseToolWriteOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toWriteToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "write", filePath: "" } : undefined;
}

function deriveOpencodeEditDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseOpencodeEditInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseOpencodeEditOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toEditToolDetail(parsedInput, parsedOutput);
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "edit", filePath: "" } : undefined;
}

function deriveOpencodeApplyPatchDetail(
  input: unknown,
  output: unknown,
): ToolCallDetail | undefined {
  const editInput = input === null ? null : parseOpencodeEditInput(input);
  if (editInput !== undefined) {
    const editOutput = output === null ? null : parseOpencodeEditOutput(output);
    if (editOutput !== undefined) {
      const detail = toEditToolDetail(editInput, editOutput);
      if (detail) {
        return detail;
      }
      return output === null || output === undefined ? { type: "edit", filePath: "" } : undefined;
    }
  }
  const patchInput = input === null ? null : parseOpencodeApplyPatchTextInput(input);
  if (patchInput !== undefined) {
    const detail = toEditToolDetail(patchInput, null);
    if (detail) {
      return detail;
    }
  }
  return output === null || output === undefined ? { type: "edit", filePath: "" } : undefined;
}

function deriveOpencodePatchDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseOpencodeApplyPatchTextInput(input);
  if (parsedInput !== undefined) {
    const detail = toEditToolDetail(parsedInput, null);
    if (detail) {
      return detail;
    }
  }
  return output === null || output === undefined ? { type: "edit", filePath: "" } : undefined;
}

function deriveOpencodeSearchDetail(
  input: unknown,
  output: unknown,
  toolName: "search" | "web_search",
): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const detail =
      toolName === "web_search"
        ? toOpencodeWebSearchDetail(parsedInput, output)
        : toSearchToolDetail({ input: parsedInput, toolName });
    if (detail) {
      return detail;
    }
  }
  return output === null || output === undefined
    ? { type: "search", query: "", toolName }
    : undefined;
}

function deriveOpencodeGrepDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput = output === null ? null : parseOpencodeGrepOutput(output);
    if (parsedOutput !== undefined) {
      const detail = toSearchToolDetail({
        input: parsedInput,
        output: parsedOutput,
        toolName: "grep",
      });
      if (detail) {
        return detail;
      }
    }
  }
  return output === null ? { type: "search", query: "", toolName: "grep" } : undefined;
}

function deriveOpencodeGlobDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  const parsedInput = input === null ? null : parseToolSearchInput(input);
  if (parsedInput !== undefined) {
    const parsedOutput =
      output === null || output === undefined ? null : (parseToolGlobOutput(output) ?? null);
    const detail = toSearchToolDetail({
      input: parsedInput,
      output: parsedOutput,
      toolName: "glob",
    });
    if (detail) {
      return detail;
    }
  }
  return output === null || output === undefined
    ? { type: "search", query: "", toolName: "glob" }
    : undefined;
}

function deriveOpencodeSkillDetail(input: unknown, output: unknown): ToolCallDetail | undefined {
  if (!isRecord(input) || typeof input.name !== "string") {
    return undefined;
  }

  let outputText: string | null = null;
  if (output !== null) {
    if (typeof output === "string") {
      outputText = output;
    } else if (isRecord(output) && typeof output.output === "string") {
      outputText = output.output;
    } else {
      return undefined;
    }
  }

  const skillName = input.name.trim();
  if (!skillName) {
    return undefined;
  }

  return {
    type: "plain_text",
    label: skillName,
    icon: "sparkles",
    ...(outputText ? { text: outputText } : {}),
  };
}

function deriveKnownOpencodeToolDetail(
  toolName: string,
  input: unknown,
  output: unknown,
): ToolCallDetail | undefined {
  switch (toolName) {
    case "shell":
    case "bash":
    case "exec_command":
      return deriveOpencodeShellDetail(input, output);
    case "read":
    case "read_file":
      return deriveOpencodeReadDetail(input, output);
    case "write":
    case "write_file":
    case "create_file":
      return deriveOpencodeWriteDetail(input, output);
    case "edit":
    case "apply_diff":
      return deriveOpencodeEditDetail(input, output);
    case "apply_patch":
      return deriveOpencodeApplyPatchDetail(input, output);
    // OpenCode v2 reports apply_patch as `patch`.
    case "patch":
      return deriveOpencodePatchDetail(input, output);
    case "search":
      return deriveOpencodeSearchDetail(input, output, "search");
    case "grep":
      return deriveOpencodeGrepDetail(input, output);
    case "glob":
      return deriveOpencodeGlobDetail(input, output);
    case "websearch":
    case "web_search":
      return deriveOpencodeSearchDetail(input, output, "web_search");
    case "skill":
      return deriveOpencodeSkillDetail(input, output);
    default:
      return undefined;
  }
}

export function deriveOpencodeToolDetail(
  toolName: string,
  input: unknown,
  output: unknown,
  metadata?: Record<string, unknown>,
): ToolCallDetail {
  const normalizedInput = input ?? null;
  const detail = deriveKnownOpencodeToolDetail(toolName, normalizedInput, output);
  if (detail) {
    return detail;
  }

  if (toolName.trim().toLowerCase() === "task") {
    const taskDetail = deriveOpencodeTaskDetail(input, output, metadata);
    if (taskDetail) {
      return taskDetail;
    }
  }

  return {
    type: "unknown",
    input: normalizedInput,
    output: output ?? null,
  };
}
