import { z } from "zod";
import { readValidatedJson, type ValidatedStorage } from "@/storage/validated-storage";

export const PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY = "@paseo:plugin-execution-approvals";

export const PluginExecutionDecisionSchema = z.enum(["approved", "declined"]);
export type PluginExecutionDecision = z.infer<typeof PluginExecutionDecisionSchema>;

const StoredPluginExecutionApprovalsSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), PluginExecutionDecisionSchema),
);

export type StoredPluginExecutionApprovals = z.infer<typeof StoredPluginExecutionApprovalsSchema>;

export interface PluginExecutionApprovalStorage extends ValidatedStorage {
  setItem(key: string, value: string): Promise<void>;
}

export async function loadPluginExecutionApprovals(
  storage: PluginExecutionApprovalStorage,
): Promise<StoredPluginExecutionApprovals> {
  const stored = await readValidatedJson(
    storage,
    PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY,
    StoredPluginExecutionApprovalsSchema,
  );
  return stored ?? {};
}

export async function savePluginExecutionApprovals(
  storage: PluginExecutionApprovalStorage,
  approvals: StoredPluginExecutionApprovals,
): Promise<void> {
  if (Object.keys(approvals).length === 0) {
    await storage.removeItem(PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY);
    return;
  }
  await storage.setItem(PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY, JSON.stringify(approvals));
}
