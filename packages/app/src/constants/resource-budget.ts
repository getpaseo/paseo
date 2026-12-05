import { WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES } from "@/screens/workspace/workspace-deck-retention";
import { isNative } from "./platform";

export interface SourceFileBudgets {
  readonly highlighted: number;
  readonly plain: number;
}

export interface PlatformResourceBudgets {
  readonly workspaceDeckRetentionLimit: number;
  readonly sourceFileBudgets: SourceFileBudgets;
}

const MOBILE_RESOURCE_BUDGETS: PlatformResourceBudgets = {
  workspaceDeckRetentionLimit: 1,
  sourceFileBudgets: { highlighted: 1024 * 1024, plain: 10 * 1024 * 1024 },
};

const WEB_RESOURCE_BUDGETS: PlatformResourceBudgets = {
  workspaceDeckRetentionLimit: WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES,
  sourceFileBudgets: { highlighted: 10 * 1024 * 1024, plain: 50 * 1024 * 1024 },
};

/** Shipping-target resolver: native phones use mobile memory budgets; web and Electron use desktop budgets. */
export function resolveResourceBudgets(input: { isNative: boolean }): PlatformResourceBudgets {
  return input.isNative ? MOBILE_RESOURCE_BUDGETS : WEB_RESOURCE_BUDGETS;
}

const RESOURCE_BUDGETS = resolveResourceBudgets({ isNative });

export const workspaceDeckRetentionLimit = RESOURCE_BUDGETS.workspaceDeckRetentionLimit;
export const sourceFileBudgets = RESOURCE_BUDGETS.sourceFileBudgets;
