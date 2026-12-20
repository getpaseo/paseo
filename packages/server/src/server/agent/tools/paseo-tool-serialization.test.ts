import { expect, test } from "vitest";
import { z } from "zod";
import {
  addModelVisibleStructuredContent,
  serializePaseoToolOutputSchema,
} from "./paseo-tool-serialization.js";
import type { PaseoToolDefinition } from "./types.js";

function createTool(outputSchema?: PaseoToolDefinition["outputSchema"]): PaseoToolDefinition {
  return {
    name: "sample_tool",
    description: "Sample tool",
    group: "agents",
    scope: "agent",
    permission: "agents:read",
    outputSchema,
    handler: async () => ({ content: [] }),
  };
}

test("emits compact JSON without duplicate *_ids= header lines", () => {
  const result = addModelVisibleStructuredContent({
    content: [],
    structuredContent: {
      providers: [
        { id: "claude", label: "Claude" },
        { id: "zai", label: "ZAI" },
      ],
      totalCount: 2,
      hasMore: false,
    },
  });

  expect(result.content).toHaveLength(1);
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  expect(text).not.toContain("_ids=");
  expect(text).toContain("providers_count=2");
  expect(text).toContain(
    '{"providers":[{"id":"claude","label":"Claude"},{"id":"zai","label":"ZAI"}],"totalCount":2,"hasMore":false}',
  );
});

test("serializes outputSchema to draft-2020-12 JSON Schema when present and undefined when absent", () => {
  expect(serializePaseoToolOutputSchema(createTool(undefined))).toBeUndefined();

  const serialized = serializePaseoToolOutputSchema(
    createTool({
      profiles: z.array(z.object({ id: z.string(), name: z.string() })),
      total: z.number().optional(),
    }),
  );

  expect(serialized).toMatchObject({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      profiles: {
        type: "array",
      },
      total: {
        type: "number",
      },
    },
    required: ["profiles"],
  });

  const discriminated = serializePaseoToolOutputSchema(
    createTool(
      z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true), value: z.string() }),
        z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) }),
      ]),
    ),
  );

  expect(discriminated).toMatchObject({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    oneOf: [
      {
        type: "object",
        properties: { ok: { const: true }, value: { type: "string" } },
        required: ["ok", "value"],
      },
      {
        type: "object",
        properties: { ok: { const: false }, error: { type: "object" } },
        required: ["ok", "error"],
      },
    ],
  });
});
