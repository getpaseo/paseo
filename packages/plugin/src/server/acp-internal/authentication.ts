import { z } from "zod";
import type { AcpAuthMethod } from "../acp.js";

const AUTH_REQUIRED_CODE = -32000;

const authMethodSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
}) satisfies z.ZodType<AcpAuthMethod>;

/** Reads `authMethods` from an `initialize` response, skipping entries it cannot identify. */
export function readAuthMethods(value: unknown): AcpAuthMethod[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = authMethodSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

export function isAuthRequiredError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === AUTH_REQUIRED_CODE
  );
}
