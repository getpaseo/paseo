import { z } from "zod";
import {
  BrowserAutomationErrorCodeSchema,
  BrowserAutomationErrorSchema,
  BrowserAutomationListTabsResultSchema,
  BrowserAutomationNewTabResultSchema,
  BrowserAutomationTabInfoSchema,
  type BrowserAutomationErrorCode,
  type BrowserAutomationExecuteResponse,
} from "@getpaseo/protocol/browser-automation/rpc-schemas";

export const BrowserHostTargetSchema = z.object({
  browserHostId: z.string(),
  label: z.string(),
  canOpenTabs: z.boolean(),
});

export type BrowserHostTarget = z.infer<typeof BrowserHostTargetSchema>;

export const BrowserToolsListTabsResultSchema = BrowserAutomationListTabsResultSchema.extend({
  tabs: z.array(
    BrowserAutomationTabInfoSchema.extend({
      browserHost: BrowserHostTargetSchema,
    }),
  ),
});

export const BrowserToolsNewTabResultSchema = BrowserAutomationNewTabResultSchema.extend({
  browserHost: BrowserHostTargetSchema,
});

export const BrowserToolsErrorCodeSchema = z.enum([
  ...BrowserAutomationErrorCodeSchema.options,
  "browser_host_ambiguous",
]);

export const BrowserToolsErrorSchema = BrowserAutomationErrorSchema.extend({
  code: BrowserToolsErrorCodeSchema,
  browserHosts: z.array(BrowserHostTargetSchema).optional(),
});

export type BrowserToolsErrorPayload = z.infer<typeof BrowserToolsErrorSchema>;

type BrowserHostResponse = BrowserAutomationExecuteResponse["payload"];
type BrowserHostSuccess = Extract<BrowserHostResponse, { ok: true }>;
type BrowserHostResult = BrowserHostSuccess["result"];
type NewTabResult = Extract<BrowserHostResult, { command: "new_tab" }>;
type ListTabsResult = Extract<BrowserHostResult, { command: "list_tabs" }>;
type BrowserHostFailure = Extract<BrowserHostResponse, { ok: false }>;

export type BrowserToolsResult =
  | Exclude<BrowserHostResult, NewTabResult | ListTabsResult>
  | z.infer<typeof BrowserToolsNewTabResultSchema>
  | z.infer<typeof BrowserToolsListTabsResultSchema>;

export type BrowserToolsResponsePayload =
  | (Omit<BrowserHostSuccess, "result"> & {
      result: BrowserToolsResult;
    })
  | (Omit<BrowserHostFailure, "error"> & { error: BrowserToolsErrorPayload });

export class BrowserToolsRequestError extends Error {
  public readonly code: BrowserAutomationErrorCode;
  public readonly retryable: boolean;

  public constructor(error: BrowserHostFailure["error"]) {
    super(error.message);
    this.name = "BrowserToolsRequestError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export function browserToolsFailure(params: {
  requestId: string;
  code: BrowserToolsErrorPayload["code"];
  message: string;
  retryable?: boolean;
  browserHosts?: BrowserHostTarget[];
}): BrowserToolsResponsePayload {
  return {
    requestId: params.requestId,
    ok: false,
    error: {
      code: params.code,
      message: params.message,
      retryable: params.retryable ?? false,
      ...(params.browserHosts ? { browserHosts: params.browserHosts } : {}),
    },
  };
}

export function createBrowserToolsRequestError(params: {
  code: BrowserAutomationErrorCode;
  message: string;
  retryable?: boolean;
}): BrowserToolsRequestError {
  return new BrowserToolsRequestError({
    code: params.code,
    message: params.message,
    retryable: params.retryable ?? false,
  });
}
