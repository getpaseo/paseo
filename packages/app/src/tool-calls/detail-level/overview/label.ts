import {
  getPaseoToolActionLabel,
  PASEO_TOOL_NAMES,
  type PaseoToolName,
} from "@getpaseo/protocol/paseo-tool-presentation/index";
import type { TFunction } from "i18next";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { OverviewSummary } from "./model";

const COMPLETED_LABEL_TO_TOOL_NAME = new Map<string, PaseoToolName>(
  PASEO_TOOL_NAMES.flatMap((toolName) => {
    const label = getPaseoToolActionLabel(`paseo.${toolName}`);
    return label ? [[label, toolName]] : [];
  }),
);

function joinSummaryParts(parts: string[], conjunction: string): string {
  if (parts.length === 0) {
    return "";
  }
  let joined = parts[0] ?? "";
  if (parts.length === 2) {
    joined = `${parts[0]} ${conjunction} ${parts[1]}`;
  } else if (parts.length > 2) {
    joined = `${parts.slice(0, -1).join(", ")}, ${conjunction} ${parts.at(-1)}`;
  }
  const firstCharacter = joined[0];
  return firstCharacter ? `${firstCharacter.toLocaleUpperCase()}${joined.slice(1)}` : joined;
}

export function formatOverviewSummaryLabel(
  summary: OverviewSummary,
  t: TFunction,
  leadingParts: readonly string[] = [],
): string {
  const parts = [...leadingParts];
  const entries = [
    [summary.editedFileCount, "toolCallGroup.editedFiles"],
    [summary.commandCount, "toolCallGroup.commands"],
    [summary.readFileCount, "toolCallGroup.readFiles"],
    [summary.searchCount, "toolCallGroup.searches"],
    [summary.otherToolCount, "toolCallGroup.otherTools"],
  ] as const;
  for (const [count, key] of entries) {
    if (count > 0) {
      parts.push(t(`${key}.${count === 1 ? "one" : "other"}`, { count }));
    }
  }
  for (const [action, count] of Object.entries(summary.paseoActions)) {
    const toolName = COMPLETED_LABEL_TO_TOOL_NAME.get(action);
    const localized = toolName
      ? t(`toolCallGroup.paseoActions.${toolName}`)
      : action.toLocaleLowerCase();
    parts.push(count === 1 ? localized : `${localized} ×${count}`);
  }
  // Reasoning stays in the details; it is not an action in a work summary.
  // Keep a label for a group containing only reasoning.
  if (parts.length === 0 && summary.thoughtCount > 0) return t("toolCallGroup.thought");
  return joinSummaryParts(parts, t("toolCallGroup.and"));
}

/**
 * One sentence of what a stretch of agent work did, such as "Edited 2 files and ran 3 commands".
 * Leading parts come first, for summaries that count more than tool calls.
 */
export function useOverviewSummaryLabel(
  summary: OverviewSummary,
  leadingParts: readonly string[] = [],
): string {
  const { t } = useTranslation();
  return useMemo(
    () => formatOverviewSummaryLabel(summary, t, leadingParts),
    [leadingParts, summary, t],
  );
}
