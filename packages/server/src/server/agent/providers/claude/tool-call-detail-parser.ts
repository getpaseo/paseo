import { z } from "zod";

import type { ToolCallDetail } from "../../agent-sdk-types.js";
import {
  ToolEditInputSchema,
  ToolEditOutputSchema,
  ToolReadInputSchema,
  ToolReadOutputSchema,
  ToolSearchInputSchema,
  ToolGrepOutputSchema,
  ToolGlobOutputSchema,
  ToolShellInputSchema,
  ToolShellOutputSchema,
  ToolWebFetchInputSchema,
  ToolWebFetchOutputSchema,
  ToolWebSearchOutputSchema,
  ToolWriteInputSchema,
  ToolWriteOutputSchema,
  toEditToolDetail,
  toFetchToolDetail,
  toReadToolDetail,
  toSearchToolDetail,
  toShellToolDetail,
  toWriteToolDetail,
  toolDetailBranchByName,
  parseKnownToolDetail,
  type ParsedToolSearchInput,
  type ParsedToolWebSearchOutput,
} from "../tool-call-detail-primitives.js";

const ClaudeGrepOutputSchema = z
  .union([
    ToolGrepOutputSchema,
    z
      .object({ output: z.string() })
      .passthrough()
      .transform(({ output }) => ({ numFiles: 0, filenames: [], content: output })),
  ])
  .nullable();

const ClaudeWebSearchHitsSchema = z.array(z.object({ title: z.string(), url: z.string() }));

interface ClaudeWebSearchTextOutput {
  webResults: Array<{ title: string; url: string }>;
}

// The tool_result text Claude Code writes for WebSearch lists each search's hits on a
// `Links: [...]` JSON line. Results that arrive without the structured Output fall back to it.
function parseClaudeWebSearchText(text: string): ClaudeWebSearchTextOutput {
  const webResults: ClaudeWebSearchTextOutput["webResults"] = [];
  for (const match of text.matchAll(/^Links: (\[.*\])\s*$/gm)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const hits = ClaudeWebSearchHitsSchema.safeParse(parsed);
    if (hits.success) {
      webResults.push(...hits.data.map(({ title, url }) => ({ title, url })));
    }
  }
  return { webResults };
}

const ClaudeWebSearchOutputSchema = z
  .union([
    ToolWebSearchOutputSchema,
    z.string().transform(parseClaudeWebSearchText),
    z
      .object({ output: z.string() })
      .passthrough()
      .transform(({ output }) => parseClaudeWebSearchText(output)),
  ])
  .nullable();

function isParsedToolWebSearchOutput(
  output: ParsedToolWebSearchOutput | ClaudeWebSearchTextOutput,
): output is ParsedToolWebSearchOutput {
  return "results" in output;
}

function toClaudeWebSearchToolDetail(
  input: ParsedToolSearchInput | null,
  output: ParsedToolWebSearchOutput | ClaudeWebSearchTextOutput | null,
): ToolCallDetail | undefined {
  if (!output || isParsedToolWebSearchOutput(output)) {
    return toSearchToolDetail({ input, output, toolName: "web_search" });
  }
  const detail = toSearchToolDetail({ input, toolName: "web_search" });
  if (detail?.type !== "search" || output.webResults.length === 0) {
    return detail;
  }
  return { ...detail, webResults: output.webResults };
}

const ClaudeToolEnvelopeSchema = z
  .object({
    name: z.string().min(1),
    input: z.unknown().nullable(),
    output: z.unknown().nullable(),
  })
  .passthrough();

const ClaudeSpeakToolDetailSchema = z
  .object({
    name: z.literal("speak"),
    input: z
      .union([
        z.string().transform((text) => ({ text })),
        z.object({ text: z.string() }).passthrough(),
      ])
      .nullable(),
    output: z.unknown().nullable(),
  })
  .transform(({ input }) => {
    const text = input?.text?.trim() ?? "";
    if (!text) {
      return undefined;
    }
    return {
      type: "unknown",
      input: text,
      output: null,
    } satisfies ToolCallDetail;
  });

const ClaudeToolDetailPass2Schema = z.union([
  toolDetailBranchByName("Bash", ToolShellInputSchema, ToolShellOutputSchema, toShellToolDetail),
  toolDetailBranchByName("bash", ToolShellInputSchema, ToolShellOutputSchema, toShellToolDetail),
  toolDetailBranchByName("shell", ToolShellInputSchema, ToolShellOutputSchema, toShellToolDetail),
  toolDetailBranchByName(
    "exec_command",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    toShellToolDetail,
  ),
  toolDetailBranchByName("Read", ToolReadInputSchema, z.unknown(), (input, output) => {
    const parsedOutput = ToolReadOutputSchema.safeParse(output);
    return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null);
  }),
  toolDetailBranchByName("read", ToolReadInputSchema, z.unknown(), (input, output) => {
    const parsedOutput = ToolReadOutputSchema.safeParse(output);
    return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null);
  }),
  toolDetailBranchByName("read_file", ToolReadInputSchema, z.unknown(), (input, output) => {
    const parsedOutput = ToolReadOutputSchema.safeParse(output);
    return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null);
  }),
  toolDetailBranchByName("view_file", ToolReadInputSchema, z.unknown(), (input, output) => {
    const parsedOutput = ToolReadOutputSchema.safeParse(output);
    return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null);
  }),
  toolDetailBranchByName("Write", ToolWriteInputSchema, ToolWriteOutputSchema, toWriteToolDetail),
  toolDetailBranchByName("write", ToolWriteInputSchema, ToolWriteOutputSchema, toWriteToolDetail),
  toolDetailBranchByName(
    "write_file",
    ToolWriteInputSchema,
    ToolWriteOutputSchema,
    toWriteToolDetail,
  ),
  toolDetailBranchByName(
    "create_file",
    ToolWriteInputSchema,
    ToolWriteOutputSchema,
    toWriteToolDetail,
  ),
  toolDetailBranchByName("Edit", ToolEditInputSchema, ToolEditOutputSchema, toEditToolDetail),
  toolDetailBranchByName("MultiEdit", ToolEditInputSchema, ToolEditOutputSchema, toEditToolDetail),
  toolDetailBranchByName("multi_edit", ToolEditInputSchema, ToolEditOutputSchema, toEditToolDetail),
  toolDetailBranchByName("edit", ToolEditInputSchema, ToolEditOutputSchema, toEditToolDetail),
  toolDetailBranchByName(
    "apply_patch",
    ToolEditInputSchema,
    ToolEditOutputSchema,
    toEditToolDetail,
  ),
  toolDetailBranchByName("apply_diff", ToolEditInputSchema, ToolEditOutputSchema, toEditToolDetail),
  toolDetailBranchByName(
    "str_replace_editor",
    ToolEditInputSchema,
    ToolEditOutputSchema,
    toEditToolDetail,
  ),
  toolDetailBranchByName(
    "WebSearch",
    ToolSearchInputSchema,
    ClaudeWebSearchOutputSchema,
    toClaudeWebSearchToolDetail,
  ),
  toolDetailBranchByName(
    "web_search",
    ToolSearchInputSchema,
    ClaudeWebSearchOutputSchema,
    toClaudeWebSearchToolDetail,
  ),
  toolDetailBranchByName("search", ToolSearchInputSchema, z.unknown(), (input) =>
    toSearchToolDetail({ input, toolName: "search" }),
  ),
  toolDetailBranchByName("Grep", ToolSearchInputSchema, ClaudeGrepOutputSchema, (input, output) =>
    toSearchToolDetail({ input, output, toolName: "grep" }),
  ),
  toolDetailBranchByName("grep", ToolSearchInputSchema, ClaudeGrepOutputSchema, (input, output) =>
    toSearchToolDetail({ input, output, toolName: "grep" }),
  ),
  toolDetailBranchByName(
    "Glob",
    ToolSearchInputSchema,
    ToolGlobOutputSchema.nullable(),
    (input, output) => toSearchToolDetail({ input, output, toolName: "glob" }),
  ),
  toolDetailBranchByName(
    "glob",
    ToolSearchInputSchema,
    ToolGlobOutputSchema.nullable(),
    (input, output) => toSearchToolDetail({ input, output, toolName: "glob" }),
  ),
  toolDetailBranchByName(
    "WebFetch",
    ToolWebFetchInputSchema,
    ToolWebFetchOutputSchema,
    toFetchToolDetail,
  ),
  toolDetailBranchByName(
    "web_fetch",
    ToolWebFetchInputSchema,
    ToolWebFetchOutputSchema,
    toFetchToolDetail,
  ),
  toolDetailBranchByName(
    "WebFetchTool",
    ToolWebFetchInputSchema,
    ToolWebFetchOutputSchema,
    toFetchToolDetail,
  ),
  toolDetailBranchByName(
    "web_fetch_tool",
    ToolWebFetchInputSchema,
    ToolWebFetchOutputSchema,
    toFetchToolDetail,
  ),
  toolDetailBranchByName(
    "webfetch",
    ToolWebFetchInputSchema,
    ToolWebFetchOutputSchema,
    toFetchToolDetail,
  ),
  toolDetailBranchByName(
    "Skill",
    z.object({ skill: z.string() }).passthrough(),
    z
      .union([
        z
          .object({ output: z.string() })
          .passthrough()
          .transform((value) => value.output),
        z.string(),
      ])
      .nullable(),
    (input, output) => {
      const skillName = input?.skill;
      if (!skillName) {
        return undefined;
      }
      return {
        type: "plain_text" as const,
        label: skillName,
        icon: "sparkles" as const,
        ...(output ? { text: output } : {}),
      } satisfies ToolCallDetail;
    },
  ),
  ClaudeSpeakToolDetailSchema,
]);

const ClaudeQuestionResultSchema = z.object({
  questions: z.array(z.object({ question: z.string().min(1) })),
  answers: z.record(z.string(), z.string()),
});

function deriveClaudeQuestionDetail(result: unknown): ToolCallDetail | undefined {
  const parsed = ClaudeQuestionResultSchema.safeParse(result);
  if (!parsed.success) return undefined;

  const { questions, answers } = parsed.data;
  const answered = questions.flatMap(({ question }) => {
    const answer = answers[question];
    return typeof answer === "string" && answer.trim() ? [{ question, answer }] : [];
  });
  const first = answered[0];
  if (!first) return undefined;

  return {
    type: "plain_text",
    label: first.question,
    text: answered.map(({ question, answer }) => `${question}\n${answer}`).join("\n\n"),
  };
}

export function deriveClaudeToolDetail({
  name,
  input,
  output,
  toolUseResult,
}: {
  name: string;
  input: unknown;
  output: unknown;
  toolUseResult: unknown;
}): ToolCallDetail {
  if (name === "AskUserQuestion" && toolUseResult !== undefined) {
    const detail = deriveClaudeQuestionDetail(toolUseResult);
    if (detail) return detail;
  }

  const structuredWebSearch =
    name === "WebSearch" || name === "web_search"
      ? ToolWebSearchOutputSchema.safeParse(toolUseResult)
      : undefined;

  const pass1 = ClaudeToolEnvelopeSchema.safeParse({
    name,
    input: input ?? null,
    output: structuredWebSearch?.success ? structuredWebSearch.data : (output ?? null),
  });
  if (!pass1.success) {
    return {
      type: "unknown",
      input: input ?? null,
      output: output ?? null,
    };
  }

  const detail = parseKnownToolDetail(ClaudeToolDetailPass2Schema, pass1.data);
  if (detail) {
    return detail;
  }

  return {
    type: "unknown",
    input: pass1.data.input,
    output: pass1.data.output,
  };
}
