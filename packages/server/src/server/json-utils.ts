export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Coerce arbitrary values into JSON-safe structures.
 * Matches JSON.stringify for undefined: object properties with undefined values
 * are omitted, while undefined array elements and top-level values become null.
 */
export function ensureValidJson(value: unknown): JsonValue {
  const seen = new WeakSet<object>();

  const sanitize = (current: unknown): JsonValue => {
    if (current === null || current === undefined) {
      return null;
    }

    if (typeof current === "string" || typeof current === "number") {
      return current;
    }

    if (typeof current === "boolean") {
      return current;
    }

    if (typeof current === "bigint") {
      return current.toString();
    }

    if (current instanceof Date) {
      return current.toISOString();
    }

    if (Array.isArray(current)) {
      return current.map((item) => sanitize(item));
    }

    if (typeof current === "object") {
      if (seen.has(current)) {
        throw new Error("Cannot serialize circular structure to JSON");
      }
      seen.add(current);
      const obj: Record<string, JsonValue> = {};
      for (const [key, val] of Object.entries(current as Record<string, unknown>)) {
        if (val === undefined) {
          continue;
        }
        obj[key] = sanitize(val);
      }
      seen.delete(current);
      return obj;
    }

    // functions, symbols, undefined, etc.
    return null;
  };

  return sanitize(value);
}
