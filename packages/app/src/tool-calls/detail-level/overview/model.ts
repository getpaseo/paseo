import {
  getPaseoToolAction,
  type PaseoToolName,
} from "@getpaseo/protocol/paseo-tool-presentation/index";
import { isTurnTrigger } from "@/agent-stream/turn-membership";

import { describeToolCall, type GroupableItem, type ToolCallRun } from "../grouping";

const DIRECT_SEARCH_TOOL_SUFFIX_PATTERN = /(?:^|[_.:/])(?:web_search|llm_context)$/;

export type OverviewPaseoAction =
  | { kind: "known"; toolName: PaseoToolName; count: number }
  | { kind: "unknown"; label: string; count: number };

export interface OverviewSummary {
  thoughtCount: number;
  editedFileCount: number;
  commandCount: number;
  readFileCount: number;
  searchCount: number;
  otherToolCount: number;
  paseoActions: readonly OverviewPaseoAction[];
}

export interface OverviewToolCallGroup {
  mode: "overview";
  run: ToolCallRun;
  summary: OverviewSummary;
  isLoading: boolean;
}

type PaseoActionIdentity =
  | { kind: "known"; toolName: PaseoToolName }
  | { kind: "unknown"; label: string };

function overviewPaseoActionKey(action: PaseoActionIdentity): string {
  return action.kind === "known" ? `known:${action.toolName}` : `unknown:${action.label}`;
}

export function hasOverviewWork(summary: OverviewSummary): boolean {
  return (
    summary.paseoActions.length > 0 ||
    summary.editedFileCount > 0 ||
    summary.commandCount > 0 ||
    summary.readFileCount > 0 ||
    summary.searchCount > 0 ||
    summary.otherToolCount > 0
  );
}

export function isSameOverviewSummary(a: OverviewSummary, b: OverviewSummary): boolean {
  if (
    a.thoughtCount !== b.thoughtCount ||
    a.editedFileCount !== b.editedFileCount ||
    a.commandCount !== b.commandCount ||
    a.readFileCount !== b.readFileCount ||
    a.searchCount !== b.searchCount ||
    a.otherToolCount !== b.otherToolCount ||
    a.paseoActions.length !== b.paseoActions.length
  ) {
    return false;
  }
  return a.paseoActions.every((action, index) => {
    const other = b.paseoActions[index];
    return (
      other !== undefined &&
      action.count === other.count &&
      overviewPaseoActionKey(action) === overviewPaseoActionKey(other)
    );
  });
}

function isSearchCall(name: string): boolean {
  return DIRECT_SEARCH_TOOL_SUFFIX_PATTERN.test(name);
}

/** Counts tool calls by what they did, for any summary of a stretch of agent work. */
export function summarizeToolCalls(calls: readonly GroupableItem[]): OverviewSummary {
  const editedFiles = new Set<string>();
  const readFiles = new Set<string>();
  let thoughtCount = 0;
  let commandCount = 0;
  let searchCount = 0;
  let otherToolCount = 0;
  const paseoActionMap = new Map<string, OverviewPaseoAction>();

  for (const call of calls) {
    if (call.kind === "thought") {
      thoughtCount += 1;
      continue;
    }
    if (isTurnTrigger(call)) continue;
    const descriptor = describeToolCall(call);
    const normalizedName = descriptor.name.trim().toLowerCase();
    const action = getPaseoToolAction(descriptor.name, descriptor.mcp);
    if (action) {
      const key = overviewPaseoActionKey(action);
      const existing = paseoActionMap.get(key);
      if (existing) {
        existing.count += 1;
      } else if (action.kind === "known") {
        paseoActionMap.set(key, { kind: "known", toolName: action.toolName, count: 1 });
      } else {
        paseoActionMap.set(key, { kind: "unknown", label: action.label, count: 1 });
      }
    } else if (descriptor.detail.type === "edit" || descriptor.detail.type === "write") {
      editedFiles.add(descriptor.detail.filePath);
    } else if (descriptor.detail.type === "shell") {
      commandCount += 1;
    } else if (descriptor.detail.type === "read") {
      readFiles.add(descriptor.detail.filePath);
    } else if (descriptor.detail.type === "search" || isSearchCall(normalizedName)) {
      searchCount += 1;
    } else {
      otherToolCount += 1;
    }
  }

  return {
    thoughtCount,
    editedFileCount: editedFiles.size,
    commandCount,
    readFileCount: readFiles.size,
    searchCount,
    otherToolCount,
    paseoActions: [...paseoActionMap.values()],
  };
}

export const EMPTY_OVERVIEW_SUMMARY: OverviewSummary = summarizeToolCalls([]);

export function buildOverviewGroup(run: ToolCallRun): OverviewToolCallGroup {
  const isLoading = run.calls.some((call) => {
    if (call.kind === "thought") return call.status !== "ready";
    const status = describeToolCall(call).status;
    return status === "running" || status === "executing";
  });
  return {
    mode: "overview",
    run,
    isLoading,
    summary: summarizeToolCalls(run.calls),
  };
}
