/** A daemon failure as clients receive it: a stable code to branch on and a message to show. */
export interface WireError {
  code: string;
  message: string;
}

/**
 * A daemon error declares its wire code with a string `code` property. Clients branch on that
 * code; the message stays human-facing. An error without one is reported as "unknown".
 */
export function toWireError(error: unknown): WireError {
  if (!(error instanceof Error)) return { code: "unknown", message: String(error) };
  const code = "code" in error && typeof error.code === "string" ? error.code : "unknown";
  return { code, message: error.message };
}
