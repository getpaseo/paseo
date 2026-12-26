import { z } from "zod";

function schemaType(schema: z.ZodType): string {
  return (schema._zod.def as { type: string }).type;
}

function unwrapSchema(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (["optional", "nullable", "default", "catch", "readonly"].includes(schemaType(current))) {
    current = (current._zod.def as unknown as { innerType: z.ZodType }).innerType;
  }
  return current;
}

function parseObjectString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return value;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

export function normalizeStringifiedObjectInput(schema: z.ZodType, input: unknown): unknown {
  const current = unwrapSchema(schema);
  const type = schemaType(current);
  if (type === "record") {
    const record = parseObjectString(input);
    if (record === null || typeof record !== "object" || Array.isArray(record)) return record;
    const valueSchema = (current._zod.def as unknown as { valueType: z.ZodType }).valueType;
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        normalizeStringifiedObjectInput(valueSchema, value),
      ]),
    );
  }
  if (type !== "object" || input === null || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const shape = (current as z.ZodObject).shape as Record<string, z.ZodType>;
  const normalized = { ...input } as Record<string, unknown>;
  for (const [key, fieldSchema] of Object.entries(shape)) {
    if (!(key in normalized)) continue;
    const fieldType = schemaType(unwrapSchema(fieldSchema));
    const value =
      fieldType === "object" || fieldType === "record"
        ? parseObjectString(normalized[key])
        : normalized[key];
    normalized[key] = normalizeStringifiedObjectInput(fieldSchema, value);
  }
  return normalized;
}
