import { z } from "zod";
import { readValidatedJson, type ValidatedStorage } from "@/storage/validated-storage";

export const PLUGIN_EXECUTION_APPROVALS_STORAGE_KEY = "@paseo:plugin-execution-approvals";
export const PLUGIN_EXECUTION_BYPASS_STORAGE_KEY = "@paseo:plugin-execution-approval-bypass";

export const PluginExecutionDecisionSchema = z.enum(["approved", "declined"]);
export type PluginExecutionDecision = z.infer<typeof PluginExecutionDecisionSchema>;

/**
 * `"approved"` on its own means no code has been recorded for the approval yet; the object form
 * covers exactly one client bundle. App versions that predate the object form delete the whole
 * key when they read it.
 */
const StoredPluginExecutionApprovalSchema = z.union([
  PluginExecutionDecisionSchema,
  z.object({ decision: z.literal("approved"), clientBundleHash: z.string().min(1) }),
]);
export type StoredPluginExecutionApproval = z.infer<typeof StoredPluginExecutionApprovalSchema>;

const StoredPluginExecutionApprovalsSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), StoredPluginExecutionApprovalSchema),
);
const StoredPluginExecutionBypassSchema = z.boolean();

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

export async function loadPluginExecutionBypass(
  storage: PluginExecutionApprovalStorage,
): Promise<boolean> {
  const stored = await readValidatedJson(
    storage,
    PLUGIN_EXECUTION_BYPASS_STORAGE_KEY,
    StoredPluginExecutionBypassSchema,
  );
  return stored ?? false;
}

export async function savePluginExecutionBypass(
  storage: PluginExecutionApprovalStorage,
  bypass: boolean,
): Promise<void> {
  if (!bypass) {
    await storage.removeItem(PLUGIN_EXECUTION_BYPASS_STORAGE_KEY);
    return;
  }
  await storage.setItem(PLUGIN_EXECUTION_BYPASS_STORAGE_KEY, JSON.stringify(true));
}
