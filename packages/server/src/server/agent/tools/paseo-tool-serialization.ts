import { z } from "zod";

import type { PaseoToolDefinition, PaseoToolResult } from "./types.js";

const EMPTY_OBJECT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {},
};

function formatStructuredContentForModel(structuredContent: unknown): string {
  if (
    !structuredContent ||
    typeof structuredContent !== "object" ||
    Array.isArray(structuredContent)
  ) {
    return JSON.stringify(structuredContent);
  }

  const record = structuredContent as Record<string, unknown>;
  const summary: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (!Array.isArray(value)) {
      continue;
    }
    summary.push(`${key}_count=${value.length}`);
  }

  const json = JSON.stringify(structuredContent);
  return summary.length > 0 ? `${summary.join("\n")}\n\n${json}` : json;
}

export function addModelVisibleStructuredContent(result: PaseoToolResult): PaseoToolResult {
  if (result.structuredContent === undefined || result.content.length > 0) {
    return result;
  }

  return {
    ...result,
    content: [
      {
        type: "text",
        text: formatStructuredContentForModel(result.structuredContent),
      },
    ],
  };
}

// Native host tools must advertise the schema the agent MCP endpoint serves.
// @modelcontextprotocol/server converts tool input schemas with zod's
// standard JSON Schema hook at the draft 2020-12 target, so do the same here.
export function serializePaseoToolInputParameters(
  tool: PaseoToolDefinition,
): Record<string, unknown> {
  if (tool.inputSchema === undefined) {
    return { ...EMPTY_OBJECT_JSON_SCHEMA };
  }
  const schema =
    tool.inputSchema instanceof z.ZodType ? tool.inputSchema : z.object(tool.inputSchema);
  return {
    type: "object",
    ...z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" }),
  };
}

export function serializePaseoToolOutputSchema(
  tool: PaseoToolDefinition,
): Record<string, unknown> | undefined {
  if (tool.outputSchema === undefined) {
    return undefined;
  }
  const schema =
    tool.outputSchema instanceof z.ZodType ? tool.outputSchema : z.object(tool.outputSchema);
  const jsonSchema = z.toJSONSchema(schema, { target: "draft-2020-12", io: "output" });
  if (jsonSchema.oneOf !== undefined || jsonSchema.anyOf !== undefined) {
    return jsonSchema;
  }
  return {
    type: "object",
    ...jsonSchema,
  };
}
