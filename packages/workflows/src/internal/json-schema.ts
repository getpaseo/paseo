import AjvImport, { type ErrorObject, type ValidateFunction } from "ajv";
import { z } from "zod";
import { isJsonObject, isJsonValue, type JsonSchema, type JsonValue } from "./expression.js";

interface AjvInstance {
  compile(schema: JsonSchema): ValidateFunction;
}

type AjvConstructor = new (options?: {
  readonly allErrors?: boolean;
  readonly strict?: boolean;
}) => AjvInstance;

function resolveAjvConstructor(): AjvConstructor {
  const mod: unknown = AjvImport;
  if (typeof mod === "function") {
    return mod as unknown as AjvConstructor;
  }
  if (typeof mod === "object" && mod !== null && "default" in mod) {
    const inner = (mod as { readonly default: unknown }).default;
    if (typeof inner === "function") {
      return inner as unknown as AjvConstructor;
    }
  }
  throw new Error("unable to resolve Ajv constructor");
}

const AjvCtor = resolveAjvConstructor();

export interface CompiledJsonSchema {
  readonly validate: ValidateFunction;
  readonly schema: JsonSchema;
}

export function normalizeJsonSchema(schema: JsonSchema): JsonSchema {
  const cloned = structuredClone(schema) as Record<string, unknown>;
  delete cloned["$schema"];
  if (!isJsonObject(cloned)) {
    throw new Error("JSON Schema must be a plain JSON object");
  }
  return cloned;
}

export function zodToJsonSchema(schema: z.ZodType): JsonSchema {
  const raw = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  delete raw["$schema"];
  if (!isJsonObject(raw)) {
    throw new Error("compiled Zod schema is not a plain JSON object");
  }
  return raw;
}

export function isZodSchema(value: unknown): value is z.ZodType {
  return value instanceof z.ZodType;
}

export function toJsonSchema(schema: JsonSchema | z.ZodType): JsonSchema {
  return isZodSchema(schema) ? zodToJsonSchema(schema) : normalizeJsonSchema(schema);
}

export function compileJsonSchema(schema: JsonSchema): CompiledJsonSchema {
  const normalized = normalizeJsonSchema(schema);
  const ajv = new AjvCtor({ allErrors: true, strict: true });
  return {
    schema: normalized,
    validate: ajv.compile(normalized),
  };
}

export function validateAgainstSchema(
  schema: JsonSchema | z.ZodType,
  value: unknown,
  prefix = "value",
): { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] } {
  if (isZodSchema(schema)) {
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      return { ok: true };
    }
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => {
        const path = issue.path.length === 0 ? prefix : `${prefix}.${issue.path.join(".")}`;
        return `${path} ${issue.message}`;
      }),
    };
  }
  const compiled = compileJsonSchema(schema);
  if (compiled.validate(value)) {
    return { ok: true };
  }
  return {
    ok: false,
    errors: formatJsonSchemaErrors(compiled.validate.errors, prefix),
  };
}

export function formatJsonSchemaErrors(
  errors: readonly ErrorObject[] | null | undefined,
  prefix = "output",
): string[] {
  return (errors ?? []).map((error) => {
    const path = error.instancePath === "" ? prefix : `${prefix}${error.instancePath}`;
    return `${path} ${error.message ?? "is invalid"}`;
  });
}

export function finiteSchemaChoices(
  schema: JsonSchema,
  path: readonly string[],
): readonly JsonValue[] | undefined {
  const node = resolveSchemaAtPath(schema, path, schema, new Set());
  if (node === undefined) {
    return undefined;
  }
  return finiteChoices(node, schema, new Set());
}

export type SchemaPathCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

/**
 * Validates that `path` (e.g. `["priority"]` or `["meta", "owner"]`) can exist on values
 * conforming to `schema`. Catches typos in `steps.<id>.outputs.<prop>` references against
 * declared `properties` while allowing open maps (`additionalProperties: true` or object schema,
 * `patternProperties`, or object schemas with no `properties`).
 */
export function validateSchemaPropertyPath(
  schema: JsonSchema,
  path: readonly string[],
): SchemaPathCheck {
  return checkPathOnNode(schema, path, [], schema, new Set());
}

function checkBranchSchemas(
  branches: readonly unknown[],
  remaining: readonly string[],
  traversed: readonly string[],
  root: unknown,
  seen: Set<unknown>,
): SchemaPathCheck | undefined {
  let lastError: SchemaPathCheck | undefined;
  for (const branch of branches) {
    const res = checkPathOnNode(branch, remaining, traversed, root, new Set(seen));
    if (res.ok) {
      return res;
    }
    lastError = res;
  }
  return lastError;
}

function checkAllOfSchema(
  branches: readonly unknown[],
  remaining: readonly string[],
  traversed: readonly string[],
  root: unknown,
  seen: Set<unknown>,
): SchemaPathCheck | undefined {
  const mergedProps: Record<string, unknown> = {};
  let hasOpenBranch = false;
  for (const branch of branches) {
    const r = resolveSchema(branch, root, new Set(seen));
    if (!isRecord(r)) {
      continue;
    }
    if (isRecord(r["properties"])) {
      Object.assign(mergedProps, r["properties"]);
    } else if (r["additionalProperties"] !== false) {
      hasOpenBranch = true;
    }
  }
  const seg = remaining[0]!;
  if (Object.hasOwn(mergedProps, seg)) {
    return checkPathOnNode(mergedProps[seg], remaining.slice(1), [...traversed, seg], root, seen);
  }
  return hasOpenBranch ? { ok: true } : undefined;
}

function checkObjectProperty(
  resolved: Record<string, unknown>,
  remaining: readonly string[],
  traversed: readonly string[],
  root: unknown,
  seen: Set<unknown>,
): SchemaPathCheck {
  const seg = remaining[0]!;
  const rest = remaining.slice(1);
  const nextTraversed = [...traversed, seg];
  const at = traversed.length === 0 ? "" : ` at "${traversed.join(".")}"`;

  const properties = resolved["properties"];
  if (isRecord(properties)) {
    if (Object.hasOwn(properties, seg)) {
      return checkPathOnNode(properties[seg], rest, nextTraversed, root, seen);
    }
    const patternProps = resolved["patternProperties"];
    if (isRecord(patternProps)) {
      for (const [pattern, subSchema] of Object.entries(patternProps)) {
        if (new RegExp(pattern, "u").test(seg)) {
          return checkPathOnNode(subSchema, rest, nextTraversed, root, seen);
        }
      }
    }
    const additional = resolved["additionalProperties"];
    if (additional === true) {
      return { ok: true };
    }
    if (isRecord(additional)) {
      return checkPathOnNode(additional, rest, nextTraversed, root, seen);
    }
    const declared = Object.keys(properties).sort().join(", ");
    return {
      ok: false,
      message: `property "${seg}" is not declared in output schema${at} (declared: ${declared || "none"})`,
    };
  }

  const additional = resolved["additionalProperties"];
  if (additional === false) {
    return { ok: false, message: `property "${seg}" is not allowed by output schema${at}` };
  }
  if (isRecord(additional)) {
    return checkPathOnNode(additional, rest, nextTraversed, root, seen);
  }
  return { ok: true };
}

function checkPathOnNode(
  node: unknown,
  remaining: readonly string[],
  traversed: readonly string[],
  root: unknown,
  seen: Set<unknown>,
): SchemaPathCheck {
  if (remaining.length === 0) {
    return { ok: true };
  }
  const resolved = resolveSchema(node, root, seen);
  if (!isRecord(resolved)) {
    return { ok: true };
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = resolved[key];
    if (Array.isArray(branches)) {
      const result = checkBranchSchemas(branches, remaining, traversed, root, seen);
      if (result !== undefined) {
        return result;
      }
    }
  }

  if (Array.isArray(resolved["allOf"])) {
    const result = checkAllOfSchema(resolved["allOf"], remaining, traversed, root, seen);
    if (result !== undefined) {
      return result;
    }
  }

  const typeField = resolved["type"];
  const acceptsObject =
    typeField === undefined ||
    typeField === "object" ||
    (Array.isArray(typeField) && typeField.includes("object"));

  if (!acceptsObject) {
    const at = traversed.length === 0 ? "root" : `"${traversed.join(".")}"`;
    return {
      ok: false,
      message: `cannot read property "${remaining[0]!}" on non-object field ${at}`,
    };
  }

  return checkObjectProperty(resolved, remaining, traversed, root, seen);
}

function resolveSchemaAtPath(
  schema: unknown,
  path: readonly string[],
  root: unknown,
  seen: Set<unknown>,
): unknown {
  const resolved = resolveSchema(schema, root, seen);
  if (resolved === undefined) {
    return undefined;
  }
  if (path.length === 0) {
    return resolved;
  }
  if (!isRecord(resolved)) {
    return undefined;
  }
  const properties = resolved["properties"];
  if (!isRecord(properties)) {
    return undefined;
  }
  return resolveSchemaAtPath(properties[path[0]!], path.slice(1), root, seen);
}

function finiteChoices(
  schema: unknown,
  root: unknown,
  seen: Set<unknown>,
): readonly JsonValue[] | undefined {
  const resolved = resolveSchema(schema, root, seen);
  if (!isRecord(resolved)) {
    return undefined;
  }
  if (Array.isArray(resolved["enum"]) && resolved["enum"].length > 0) {
    return resolved["enum"].filter(isJsonValue);
  }
  if (isJsonValue(resolved["const"])) {
    return [resolved["const"]];
  }
  return undefined;
}

function resolveSchema(schema: unknown, root: unknown, seen: Set<unknown>): unknown {
  if (!isRecord(schema)) {
    return undefined;
  }
  if (typeof schema["$ref"] !== "string") {
    return schema;
  }
  if (seen.has(schema)) {
    return undefined;
  }
  seen.add(schema);
  const target = resolveLocalReference(root, schema["$ref"]);
  return target === undefined ? undefined : resolveSchema(target, root, seen);
}

function resolveLocalReference(root: unknown, reference: string): unknown {
  if (!reference.startsWith("#/")) {
    return undefined;
  }
  let current: unknown = root;
  for (const segment of reference.slice(2).split("/")) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return current;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
