import type { AcpRequestContext } from "../acp.js";
import type { ProviderPermissionResponse, ProviderTimelineItem } from "../provider.js";

export type PlanApprovalOutcome = "approved" | "rejected" | "canceled";

export interface EncodedQuestionCardOptions<Value> {
  options: Array<{ label: string; description?: string }>;
  valuesByLabel: ReadonlyMap<string, Value>;
}

/**
 * The question card joins multi-select labels with `", "`, so commas followed by whitespace are
 * collapsed and colliding labels get numeric suffixes before mapping back to provider values.
 */
export function encodeQuestionCardOptions<Item, Value>(
  items: readonly Item[],
  {
    multiSelect,
    getLabel,
    getDescription,
    getValue,
  }: {
    multiSelect: boolean;
    getLabel(item: Item): string;
    getDescription?(item: Item): string | null | undefined;
    getValue(item: Item): Value;
  },
): EncodedQuestionCardOptions<Value> {
  const valuesByLabel = new Map<string, Value>();
  const options: Array<{ label: string; description?: string }> = [];
  for (const item of items) {
    const rawLabel = getLabel(item);
    let cardLabel = rawLabel;
    if (multiSelect) {
      const safe = rawLabel.replace(/,\s+/g, ",");
      let unique = safe;
      for (let copy = 2; valuesByLabel.has(unique); copy += 1) {
        unique = `${safe} (${copy})`;
      }
      cardLabel = unique;
    }
    valuesByLabel.set(cardLabel, getValue(item));
    const description = getDescription?.(item);
    const entry: { label: string; description?: string } = { label: cardLabel };
    if (description) entry.description = description;
    options.push(entry);
  }
  return { options, valuesByLabel };
}

/** Decodes a question card answer string back into matched provider values and optional free text. */
export function decodeQuestionCardAnswer<Value>({
  multiSelect,
  valuesByLabel,
  answer,
}: {
  multiSelect: boolean;
  valuesByLabel: ReadonlyMap<string, Value>;
  answer: string;
}): { values: Value[]; other?: string } {
  if (!multiSelect) {
    const value = valuesByLabel.get(answer);
    return value === undefined ? { values: [], other: answer } : { values: [value] };
  }
  // The card sends checked option labels first, then any free-text entry.
  const parts = answer.split(", ");
  const values: Value[] = [];
  let index = 0;
  while (index < parts.length) {
    const value = valuesByLabel.get(parts[index]!);
    if (value === undefined) break;
    values.push(value);
    index += 1;
  }
  const other = parts.slice(index).join(", ");
  return other ? { values, other } : { values };
}

/** Builds the canonical `plan_approval` timeline row shared by ACP plan approval cards. */
export function planApprovalRow({
  id,
  text,
  outcome,
}: {
  id: string;
  text: string;
  outcome: PlanApprovalOutcome;
}): ProviderTimelineItem {
  const row = {
    type: "tool_call",
    id,
    callId: id,
    name: "plan_approval",
    detail: { type: "plan", text },
    error: null,
  } as const;
  if (outcome === "canceled") return { ...row, status: "canceled" };
  return { ...row, status: "completed", metadata: { approved: outcome === "approved" } };
}

/** True when a permission denial came from a stopped turn or closed session rather than the user. */
export function isWithdrawnPermissionResponse(response: ProviderPermissionResponse): boolean {
  return (
    response.behavior === "deny" &&
    response.selectedActionId === undefined &&
    response.message === undefined
  );
}

/**
 * Prompts the user with Paseo's plan approval card, resolves whether it was approved, rejected, or
 * withdrawn, emits the settled `plan_approval` timeline row, and returns the raw response.
 */
export async function promptPlanApproval(
  context: AcpRequestContext,
  { id, title, text }: { id: string; title?: string; text: string },
): Promise<{ outcome: PlanApprovalOutcome; response: ProviderPermissionResponse }> {
  const response = await context.promptPermission({
    name: "plan_approval",
    kind: "plan",
    title: title?.trim() || "Plan",
    input: { plan: text },
    metadata: { planText: text },
    actions: [
      { id: "dismiss", label: "Dismiss", behavior: "deny", variant: "danger", intent: "dismiss" },
      {
        id: "implement",
        label: "Implement",
        behavior: "allow",
        variant: "primary",
        intent: "implement",
      },
    ],
  });
  let outcome: PlanApprovalOutcome;
  if (response.behavior === "allow") {
    outcome = "approved";
  } else {
    outcome = isWithdrawnPermissionResponse(response) ? "canceled" : "rejected";
  }
  context.emit({ type: "timeline", item: planApprovalRow({ id, text, outcome }) });
  return { outcome, response };
}
