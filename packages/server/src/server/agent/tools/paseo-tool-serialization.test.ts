import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { expect, test } from "vitest";
import { z } from "zod";
import {
  addModelVisibleStructuredContent,
  serializePaseoToolOutputSchema,
} from "./paseo-tool-serialization.js";
import { BUILTIN_TOOL_METADATA } from "./tool-metadata.js";
import type { PaseoToolDefinition } from "./types.js";

function createTool(outputSchema?: PaseoToolDefinition["outputSchema"]): PaseoToolDefinition {
  return {
    name: "sample_tool",
    description: "Sample tool",
    ...BUILTIN_TOOL_METADATA.list_profiles,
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
});

test("serializes ZodType discriminatedUnion outputSchema with root type object", () => {
  const schema = z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: z.string() }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]);
  const serialized = serializePaseoToolOutputSchema(createTool(schema));
  expect(serialized).toBeDefined();
  expect(serialized).toMatchObject({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    oneOf: expect.any(Array),
  });

  const validate = new AjvJsonSchemaValidator().getValidator(
    serialized as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
  );
  expect(validate({ ok: true, value: "ready" }).valid).toBe(true);
  expect(validate({ ok: false, error: "failed" }).valid).toBe(true);
  expect(validate({ ok: true, value: "ready", extra: true }).valid).toBe(false);
  expect(validate({ ok: true, error: "wrong-branch" }).valid).toBe(false);
});

test("serializes ZodObject outputSchema directly", () => {
  const serialized = serializePaseoToolOutputSchema(
    createTool(z.object({ status: z.literal("ok"), count: z.number().int() })),
  );
  expect(serialized).toMatchObject({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      status: { const: "ok" },
      count: { type: "integer" },
    },
    required: ["status", "count"],
    additionalProperties: false,
  });
});

test("rejects non-object outputSchema unions at compile time", () => {
  // @ts-expect-error Output schemas must produce object structuredContent.
  createTool(z.union([z.object({ ok: z.literal(true) }), z.string()]));
});
