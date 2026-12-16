import { z } from "zod";

import type { ToolCallDetail } from "../../agent-sdk-types.js";
import { stripCwdPrefix } from "@getpaseo/protocol/path-utils";
import {
  ToolEditInputSchema,
  ToolEditOutputSchema,
  ToolReadInputSchema,
  ToolReadOutputWithPathSchema,
  ToolSearchInputSchema,
  ToolShellInputSchema,
  ToolShellOutputSchema,
  ToolWriteInputSchema,
  ToolWriteOutputSchema,
  type ParsedToolSearchInput,
  isWebUrl,
  toEditToolDetail,
  toReadToolDetail,
  toSearchToolDetail,
  toShellToolDetail,
  toWriteToolDetail,
  toolDetailBranchByNameWithCwd,
  parseKnownToolDetail,
} from "../tool-call-detail-primitives.js";

export interface CodexToolDetailContext {
  cwd?: string | null;
}

const CodexToolEnvelopeSchema = z
  .object({
    name: z.string().min(1),
    input: z.unknown().nullable(),
    output: z.unknown().nullable(),
    cwd: z.string().nullable().optional(),
  })
  .passthrough();

const CodexSpeakToolDetailSchema = z
  .object({
    name: z.literal("speak"),
    input: z
      .union([
        z.string().transform((text) => ({ text })),
        z.object({ text: z.string() }).passthrough(),
      ])
      .nullable(),
    output: z.unknown().nullable(),
    cwd: z.string().nullable().optional(),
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

const CodexLooseEditOutputSchema = z.unknown().transform((value) => {
  const parsed = ToolEditOutputSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
});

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

function normalizePathForCwd(cwd: string | null): (filePath: string) => string | undefined {
  return (filePath) => normalizeCodexFilePath(filePath, cwd);
}

const CodexToolDetailPass2Schema = z.union([
  toolDetailBranchByNameWithCwd(
    "Bash",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    (input, output) => toShellToolDetail(input, output),
  ),
  toolDetailBranchByNameWithCwd(
    "shell",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    (input, output) => toShellToolDetail(input, output),
  ),
  toolDetailBranchByNameWithCwd(
    "bash",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    (input, output) => toShellToolDetail(input, output),
  ),
  toolDetailBranchByNameWithCwd(
    "exec",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    (input, output) => toShellToolDetail(input, output),
  ),
  toolDetailBranchByNameWithCwd(
    "exec_command",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    (input, output) => toShellToolDetail(input, output),
  ),
  toolDetailBranchByNameWithCwd(
    "command",
    ToolShellInputSchema,
    ToolShellOutputSchema,
    (input, output) => toShellToolDetail(input, output),
  ),
  toolDetailBranchByNameWithCwd("read", ToolReadInputSchema, z.unknown(), (input, output, cwd) => {
    const parsedOutput = ToolReadOutputWithPathSchema.safeParse(output);
    return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null, {
      normalizePath: normalizePathForCwd(cwd),
    });
  }),
  toolDetailBranchByNameWithCwd(
    "read_file",
    ToolReadInputSchema,
    z.unknown(),
    (input, output, cwd) => {
      const parsedOutput = ToolReadOutputWithPathSchema.safeParse(output);
      return toReadToolDetail(input, parsedOutput.success ? parsedOutput.data : null, {
        normalizePath: normalizePathForCwd(cwd),
      });
    },
  ),
  toolDetailBranchByNameWithCwd(
    "write",
    ToolWriteInputSchema,
    ToolWriteOutputSchema,
    (input, output, cwd) =>
      toWriteToolDetail(input, output, { normalizePath: normalizePathForCwd(cwd) }),
  ),
  toolDetailBranchByNameWithCwd(
    "write_file",
    ToolWriteInputSchema,
    ToolWriteOutputSchema,
    (input, output, cwd) =>
      toWriteToolDetail(input, output, { normalizePath: normalizePathForCwd(cwd) }),
  ),
  toolDetailBranchByNameWithCwd(
    "create_file",
    ToolWriteInputSchema,
    ToolWriteOutputSchema,
    (input, output, cwd) =>
      toWriteToolDetail(input, output, { normalizePath: normalizePathForCwd(cwd) }),
  ),
  toolDetailBranchByNameWithCwd(
    "edit",
    ToolEditInputSchema,
    CodexLooseEditOutputSchema,
    (input, output, cwd) =>
      toEditToolDetail(input, output, { normalizePath: normalizePathForCwd(cwd) }),
  ),
  toolDetailBranchByNameWithCwd(
    "apply_patch",
    ToolEditInputSchema,
    CodexLooseEditOutputSchema,
    (input, output, cwd) =>
      toEditToolDetail(input, output, { normalizePath: normalizePathForCwd(cwd) }),
  ),
  toolDetailBranchByNameWithCwd(
    "apply_diff",
    ToolEditInputSchema,
    CodexLooseEditOutputSchema,
    (input, output, cwd) =>
      toEditToolDetail(input, output, { normalizePath: normalizePathForCwd(cwd) }),
  ),
  toolDetailBranchByNameWithCwd("search", ToolSearchInputSchema, z.unknown(), (input) =>
    toSearchToolDetail({ input, toolName: "search" }),
  ),
  toolDetailBranchByNameWithCwd("web_search", ToolSearchInputSchema, z.unknown(), (input, output) =>
    toCodexWebSearchDetail({ input, output }),
  ),
  CodexSpeakToolDetailSchema,
]);

// Codex passes web search hits through as opaque JSON so new result types can
// ship without a Codex release; keep the ones that link to a web page.
const CodexWebSearchHitSchema = z
  .object({ url: z.string().refine(isWebUrl), title: z.string().nullable().optional() })
  .passthrough();

const CodexWebSearchResultsSchema = z.object({ results: z.array(z.unknown()) });

function toCodexWebSearchDetail(params: {
  input: ParsedToolSearchInput | null;
  output: unknown;
}): ToolCallDetail | undefined {
  const { input, output } = params;
  const results = CodexWebSearchResultsSchema.safeParse(output);
  if (!results.success) {
    return toSearchToolDetail({ input, toolName: "web_search" });
  }
  const webResults: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  for (const entry of results.data.results) {
    const hit = CodexWebSearchHitSchema.safeParse(entry);
    if (!hit.success || seen.has(hit.data.url)) {
      continue;
    }
    seen.add(hit.data.url);
    webResults.push({ title: hit.data.title?.trim() || hit.data.url, url: hit.data.url });
  }
  if (webResults.length === 0) {
    return toSearchToolDetail({ input, toolName: "web_search" });
  }
  return { type: "search", query: input?.query ?? "", toolName: "web_search", webResults };
}

export function deriveCodexToolDetail(params: {
  name: string;
  input: unknown;
  output: unknown;
  cwd?: string | null;
}): ToolCallDetail {
  const pass1 = CodexToolEnvelopeSchema.safeParse({
    name: params.name,
    input: params.input ?? null,
    output: params.output ?? null,
    cwd: params.cwd ?? null,
  });
  if (!pass1.success) {
    return {
      type: "unknown",
      input: params.input ?? null,
      output: params.output ?? null,
    };
  }

  const detail = parseKnownToolDetail(CodexToolDetailPass2Schema, pass1.data);
  if (detail) {
    return detail;
  }

  return {
    type: "unknown",
    input: pass1.data.input,
    output: pass1.data.output,
  };
}
