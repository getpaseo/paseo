import type { McpToolIdentity } from "../agent-types.js";
import { getPaseoToolLeafName } from "../tool-name-normalization.js";
import { getPaseoToolEntry, type PaseoToolDetailSpec } from "./catalog.js";

export interface PaseoToolDetailField {
  label: string;
  value: string;
}

export type PaseoToolDetailSection =
  | {
      kind: "prose";
      title: string;
      text: string;
    }
  | {
      kind: "fields";
      title: string;
      fields: PaseoToolDetailField[];
    };

const FIELD_LABELS: Readonly<Record<string, string>> = {
  agentId: "Agent",
  archivedAgentIds: "Archived agents",
  archiveOnFinish: "Archive on finish",
  baseBranch: "Base branch",
  branchName: "New branch",
  browserId: "Browser tab",
  clearExpires: "Clear expiry",
  currentModeId: "Current mode",
  cwd: "Working directory",
  deltaX: "Horizontal delta",
  deltaY: "Vertical delta",
  detached: "Detached",
  doubleClick: "Double click",
  expiresIn: "Expires in",
  expiresAt: "Expires",
  filePaths: "Files",
  fullPage: "Full page",
  initialPrompt: "Prompt",
  id: "ID",
  lastMessage: "Last message",
  maxEntries: "Maximum entries",
  maxRuns: "Maximum runs",
  modeId: "Mode",
  newMode: "New mode",
  nextRunAt: "Next run",
  notifyOnFinish: "Notify on finish",
  internal: "Internal",
  prNumber: "Change request",
  projectId: "Project",
  removedDirectory: "Removed directory",
  requestId: "Request",
  scriptName: "Script",
  serverId: "Host",
  sessionMode: "Session mode",
  sinceHours: "Since (hours)",
  sourceRef: "Source",
  subscribe: "Subscribe",
  subscribed: "Subscribed",
  targetRef: "Target",
  targetStatus: "Status",
  targetWaitingOn: "Waiting on",
  terminalId: "Terminal",
  thinkingOptionId: "Thinking",
  timeoutMs: "Timeout (ms)",
  updateCount: "Updates",
  workspaceId: "Workspace",
  worktreeSlug: "Worktree",
};

interface CachedOrder {
  readonly keys: readonly string[];
  readonly rank: ReadonlyMap<string, number>;
  readonly unique: boolean;
  readonly compare: (left: string, right: string) => number;
}

const EMPTY_DETAIL_SPEC: PaseoToolDetailSpec = {};
const keyCollator = new Intl.Collator();
const orderRankCache = new WeakMap<readonly string[], CachedOrder>();
const includedKeysCache = new WeakMap<
  readonly string[],
  { readonly keys: readonly string[]; readonly included: ReadonlySet<string> }
>();
const humanizedKeyCache = new Map<string, string>();
const MAX_HUMANIZED_KEY_CACHE = 512;

function compareKeys(left: string, right: string): number {
  return left === right ? 0 : keyCollator.compare(left, right);
}

// Readonly array types do not prevent callers from editing an array between calls.
function matchesCachedKeys(keys: readonly string[], cachedKeys: readonly string[]): boolean {
  return keys.length === cachedKeys.length && cachedKeys.every((key, index) => key === keys[index]);
}

function getCachedOrder(order: readonly string[]): CachedOrder {
  let cached = orderRankCache.get(order);
  if (!cached || !matchesCachedKeys(order, cached.keys)) {
    const rank = new Map<string, number>();
    for (let i = 0; i < order.length; i += 1) {
      const key = order[i];
      if (key !== undefined) {
        rank.set(key, i);
      }
    }
    cached = {
      keys: [...order],
      rank,
      unique: rank.size === order.length,
      compare(left: string, right: string): number {
        const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER;
        return leftRank - rightRank || compareKeys(left, right);
      },
    };
    orderRankCache.set(order, cached);
  }
  return cached;
}

function getIncludedKeysSet(includedKeys: readonly string[]): ReadonlySet<string> {
  let cached = includedKeysCache.get(includedKeys);
  if (!cached || !matchesCachedKeys(includedKeys, cached.keys)) {
    cached = { keys: [...includedKeys], included: new Set(includedKeys) };
    includedKeysCache.set(includedKeys, cached);
  }
  return cached.included;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function humanizeKey(key: string): string {
  const known = FIELD_LABELS[key];
  if (known) return known;
  const cached = humanizedKeyCache.get(key);
  if (cached !== undefined) return cached;
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .split(" ")
    .filter(Boolean);
  const sentence = words.join(" ").toLowerCase();
  const result = `${sentence[0]?.toUpperCase() ?? ""}${sentence.slice(1)}`;
  if (humanizedKeyCache.size < MAX_HUMANIZED_KEY_CACHE) {
    humanizedKeyCache.set(key, result);
  }
  return result;
}

function formatValue(value: unknown, depth = 0): string {
  if (value === null) return "None";
  if (value === undefined) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "None";
    return value.map((item) => `• ${indentMultiline(formatValue(item, depth + 1), 2)}`).join("\n");
  }
  if (isRecord(value)) {
    const parts: string[] = [];
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const child = value[key];
      if (child === undefined) continue;
      const formatted = formatValue(child, depth + 1);
      parts.push(`${humanizeKey(key)}: ${indentMultiline(formatted, 2)}`);
    }
    return parts.length === 0 ? "None" : parts.join("\n");
  }
  return String(value);
}

function indentMultiline(value: string, spaces: number): string {
  if (!value.includes("\n")) return value;
  const indentation = spaces === 2 ? "  " : " ".repeat(spaces);
  return value.replace(/\n/g, `\n${indentation}`);
}

function collectExactOrderKeys(
  value: Record<string, unknown>,
  order: readonly string[],
  omittedKey?: string,
): string[] {
  const keys: string[] = [];
  for (let i = 0; i < order.length; i += 1) {
    const key = order[i];
    if (
      key !== undefined &&
      key !== omittedKey &&
      value[key] !== undefined &&
      Object.prototype.propertyIsEnumerable.call(value, key)
    ) {
      keys.push(key);
    }
  }
  return keys;
}

function sortKeys(keys: string[], compare: (left: string, right: string) => number): string[] {
  if (keys.length === 2) {
    const first = keys[0];
    const second = keys[1];
    if (first !== undefined && second !== undefined && compare(first, second) > 0) {
      keys[0] = second;
      keys[1] = first;
    }
    return keys;
  }
  keys.sort(compare);
  return keys;
}

function orderedKeys(
  value: Record<string, unknown>,
  order?: readonly string[],
  omittedKey?: string,
  includedKeys?: readonly string[],
): string[] {
  if (includedKeys !== undefined) {
    if (includedKeys.length === 0) return [];
    if (order === includedKeys && getCachedOrder(order).unique) {
      return collectExactOrderKeys(value, order, omittedKey);
    }
  }

  const included = includedKeys ? getIncludedKeysSet(includedKeys) : null;
  const keys: string[] = [];
  for (const key in value) {
    if (
      key !== omittedKey &&
      Object.prototype.hasOwnProperty.call(value, key) &&
      value[key] !== undefined &&
      (!included || included.has(key))
    ) {
      keys.push(key);
    }
  }

  if (keys.length <= 1) return keys;
  const compare = order && order.length > 0 ? getCachedOrder(order).compare : compareKeys;
  return sortKeys(keys, compare);
}

export function orderedEntries(
  value: Record<string, unknown>,
  order: readonly string[] = [],
  omittedKey?: string,
  includedKeys?: readonly string[],
): Array<[string, unknown]> {
  const keys = orderedKeys(value, order, omittedKey, includedKeys);
  const entries: Array<[string, unknown]> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key !== undefined) {
      entries.push([key, value[key]]);
    }
  }
  return entries;
}

function fieldsFromValue(
  value: unknown,
  order?: readonly string[],
  omittedKey?: string,
  includedKeys?: readonly string[],
): PaseoToolDetailField[] {
  if (value === null || value === undefined) return [];
  if (!isRecord(value)) {
    const formatted = formatValue(value);
    return formatted ? [{ label: "Value", value: formatted }] : [];
  }
  const keys = orderedKeys(value, order, omittedKey, includedKeys);
  const fields: PaseoToolDetailField[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key !== undefined) {
      fields.push({
        label: humanizeKey(key),
        value: formatValue(value[key]),
      });
    }
  }
  return fields;
}

function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function unwrapMcpResult(output: unknown): unknown {
  if (!isRecord(output)) return output;

  if (output.structuredContent !== undefined) {
    return output.structuredContent;
  }

  if (Array.isArray(output.content) && output.content.length === 1) {
    const item = output.content[0];
    if (isRecord(item) && item.type === "text") {
      return parseJsonText(item.text) ?? item.text;
    }
  }

  return output;
}

export function buildPaseoToolDetailSections(
  toolName: string,
  input: unknown,
  output: unknown,
  mcp?: McpToolIdentity,
): PaseoToolDetailSection[] | null {
  const leafName = getPaseoToolLeafName(toolName, mcp);
  if (!leafName) return null;

  const spec: PaseoToolDetailSpec = getPaseoToolEntry(leafName)?.detail ?? EMPTY_DETAIL_SPEC;
  const sections: PaseoToolDetailSection[] = [];
  if (spec.promptField && isRecord(input)) {
    const prompt = input[spec.promptField];
    if (typeof prompt === "string" && prompt.length > 0) {
      sections.push({ kind: "prose", title: "Prompt", text: prompt });
    }
  }

  const inputFields = fieldsFromValue(input, spec.inputOrder, spec.promptField);
  if (inputFields.length > 0) {
    sections.push({ kind: "fields", title: "Details", fields: inputFields });
  }

  const outputFields = fieldsFromValue(
    unwrapMcpResult(output),
    spec.outputFields,
    undefined,
    spec.outputFields,
  );
  if (outputFields.length > 0) {
    sections.push({ kind: "fields", title: "Result", fields: outputFields });
  }
  return sections;
}
