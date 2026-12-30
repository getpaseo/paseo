import { classifyLink } from "./link-classification.js";

export const HELLO_REJECTED_ACTION_URL_MAX = 2048;
export const HELLO_REJECTED_ACTION_LABEL_MAX = 120;

export interface HelloRejectedOpenUrlAction {
  type: "open_url";
  url: string;
  label?: string;
}

export type HelloRejectedAction = HelloRejectedOpenUrlAction;

/** Validates a refusal action at a boundary, allowing only `http:` and `https:` destinations. */
export function parseHelloRejectedAction(raw: unknown): HelloRejectedAction | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as { type?: unknown; url?: unknown; label?: unknown };
  if (candidate.type !== "open_url" || typeof candidate.url !== "string") return undefined;
  const trimmedUrl = candidate.url.trim();
  if (trimmedUrl.length === 0 || trimmedUrl.length > HELLO_REJECTED_ACTION_URL_MAX)
    return undefined;
  const classified = classifyLink(trimmedUrl);
  if (classified.kind !== "web") return undefined;
  const trimmedLabel =
    typeof candidate.label === "string" && candidate.label.trim().length > 0
      ? candidate.label.trim().slice(0, HELLO_REJECTED_ACTION_LABEL_MAX)
      : undefined;
  return trimmedLabel !== undefined
    ? { type: "open_url", url: classified.url, label: trimmedLabel }
    : { type: "open_url", url: classified.url };
}
