import type { McpToolIdentity, ToolCallDetail } from "../agent-types.js";
import { getPaseoToolLeafName, isPaseoToolName } from "../tool-name-normalization.js";
import { getPaseoToolEntry, PASEO_TOOL_CATALOG, type PaseoToolName } from "./catalog.js";
import { toSummaryText } from "./summary-text.js";

export { legacyAgentNotificationToolCall } from "./agent-message.js";
export {
  buildPaseoToolDetailSections,
  type PaseoToolDetailField,
  type PaseoToolDetailSection,
} from "./detail-sections.js";
export { MAX_SUMMARY_CHARS } from "./summary-text.js";
export type { PaseoToolName };

export interface PaseoToolDisplayInput {
  toolName: string;
  mcp?: McpToolIdentity;
  detail: ToolCallDetail;
  /** Title of the agent named by the call's `agentId`, when the caller knows it. */
  targetAgentTitle?: string;
}

export interface PaseoToolDisplay {
  displayName: string;
  summary?: string;
}

export const PASEO_TOOL_NAMES = Object.keys(PASEO_TOOL_CATALOG) as readonly PaseoToolName[];

/** Returns null for tools outside the Paseo namespace. */
export function buildPaseoToolDisplay(input: PaseoToolDisplayInput): PaseoToolDisplay | null {
  // Canonical details own internal lifecycle rows such as worktree setup.
  if (input.detail.type !== "unknown") return null;
  const leafName = paseoLeafName(input.toolName, input.mcp);
  if (!leafName) return null;
  const entry = getPaseoToolEntry(leafName);
  if (!entry) return { displayName: humanizeLeafName(leafName) };

  const toolInput = readToolInput(input.detail);
  const targetAgent = input.targetAgentTitle ?? readString(toolInput.agentId);
  const summary = formatContext(entry.context?.(toolInput, targetAgent));
  return { displayName: entry.label, ...(summary ? { summary } : {}) };
}

/** A semantic action label for summaries, sharing the tool presentation catalog. */
export function getPaseoToolActionLabel(toolName: string, mcp?: McpToolIdentity): string | null {
  const leafName = paseoLeafName(toolName, mcp);
  if (!leafName) return null;
  return getPaseoToolEntry(leafName)?.completedLabel ?? humanizeLeafName(leafName);
}

/** The agent a Paseo call acts on, so callers can resolve its title. */
export function getPaseoToolTargetAgentId(
  toolName: string,
  detail: ToolCallDetail | undefined,
  mcp?: McpToolIdentity,
): string | null {
  if (!detail || !paseoLeafName(toolName, mcp)) return null;
  return readString(readToolInput(detail).agentId) ?? null;
}

export interface PaseoToolAgentModel {
  provider: string;
  /** Null when the call names only a provider. */
  model: string | null;
}

/** The provider and model a call creates an agent with, so callers can resolve their names. */
export function getPaseoToolCreatedAgentModel(
  toolName: string,
  detail: ToolCallDetail | undefined,
  mcp?: McpToolIdentity,
): PaseoToolAgentModel | null {
  if (!detail || paseoLeafName(toolName, mcp) !== "create_agent") return null;
  // `create_agent` takes both in one `<provider>/<model>` string. The model may contain slashes.
  const [providerPart, ...modelParts] = (readString(readToolInput(detail).provider) ?? "").split(
    "/",
  );
  const provider = providerPart.trim();
  const model = modelParts.join("/").trim();
  return provider ? { provider, model: model || null } : null;
}

function paseoLeafName(toolName: string, mcp: McpToolIdentity | undefined): string | null {
  if (isPaseoToolName(toolName, mcp)) return getPaseoToolLeafName(toolName, mcp);
  if (mcp) return null;
  const normalized = toolName.trim().toLowerCase();
  return normalized.startsWith("paseo_") && !normalized.startsWith("paseo__")
    ? normalized.slice("paseo_".length)
    : null;
}

function readToolInput(detail: ToolCallDetail): Readonly<Record<string, unknown>> {
  if (detail.type !== "unknown") return {};
  const value = detail.input;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function formatContext(value: unknown): string | undefined {
  if (typeof value === "string") return toSummaryText(value);
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const [first, ...rest] = value;
    const head = typeof first === "string" ? toSummaryText(first) : undefined;
    if (!head) return undefined;
    return rest.length > 0 ? `${head} +${rest.length}` : head;
  }
  return undefined;
}

function humanizeLeafName(leafName: string): string {
  const sentence = leafName
    .replace(/[._-]+/g, " ")
    .trim()
    .toLowerCase();
  return `${sentence[0]?.toUpperCase() ?? ""}${sentence.slice(1)}`;
}
