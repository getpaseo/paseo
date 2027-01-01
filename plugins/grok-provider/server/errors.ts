import type { AcpErrorContext } from "@getpaseo/plugin/server/acp";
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

function friendlyMessage(error: ProviderError, context: AcpErrorContext): string | undefined {
  if (context.code === -32000) {
    return `Grok Build is not signed in. ${GROK_SIGN_IN_HINT}`;
  }
  const data = errorDataSchema.safeParse(context.data).data;
  const detail = `${error.message} ${data?.message ?? ""}`;
  if (detail.includes("subscription:free-usage-exhausted")) {
    return "Grok Build free usage is used up. Wait for it to reset or upgrade your plan.";
  }
  if (data?.http_status === 402 || /\b402\b.*balance exhausted/is.test(detail)) {
    return "Grok Build usage balance is exhausted. Add credits or wait for your plan to reset.";
  }
  // -32003 is Grok's rate limit; its data says which limit was hit.
  if (context.code === -32003 || error.message === "Internal error") return data?.message;
  return undefined;
}

export function mapGrokError(error: ProviderError, context: AcpErrorContext): ProviderError {
  const message = friendlyMessage(error, context);
  if (!message) return error;
  return { ...error, message };
}
