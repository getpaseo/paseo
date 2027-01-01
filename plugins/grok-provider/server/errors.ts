import type { ProviderError } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { GROK_SIGN_IN_HINT } from "./cli.js";

const errorDataSchema = z.union([
  z.string().transform((message) => ({ message, http_status: undefined })),
  z.object({
    message: z.string().optional().catch(undefined),
    http_status: z.number().optional().catch(undefined),
  }),
]);

// The ACP runtime carries a JSON-RPC error's `data` at the end of the diagnostic.
function readErrorData(
  diagnostic: string | undefined,
): z.infer<typeof errorDataSchema> | undefined {
  const marker = " | data=";
  const start = diagnostic?.indexOf(marker) ?? -1;
  if (!diagnostic || start === -1) return undefined;
  try {
    return errorDataSchema.safeParse(JSON.parse(diagnostic.slice(start + marker.length))).data;
  } catch {
    return undefined;
  }
}

function friendlyMessage(error: ProviderError): string | undefined {
  if (error.code === "-32000") {
    return `Grok Build is not signed in. ${GROK_SIGN_IN_HINT}`;
  }
  const data = readErrorData(error.diagnostic);
  const detail = `${error.message} ${data?.message ?? ""}`;
  if (detail.includes("subscription:free-usage-exhausted")) {
    return "Grok Build free usage is used up. Wait for it to reset or upgrade your plan.";
  }
  if (data?.http_status === 402 || /\b402\b.*balance exhausted/is.test(detail)) {
    return "Grok Build usage balance is exhausted. Add credits or wait for your plan to reset.";
  }
  // -32003 is Grok's rate limit; its data says which limit was hit.
  if (error.code === "-32003" || error.message === "Internal error") return data?.message;
  return undefined;
}

export function mapGrokError(error: ProviderError): ProviderError {
  const message = friendlyMessage(error);
  return message ? { ...error, message } : error;
}
