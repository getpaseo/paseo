import { z } from "zod";
import { ForgeSearchItemSchema } from "@getpaseo/protocol/messages";

import { WorkspaceDraftTabSetupStorageSchema } from "@/stores/workspace-layout-storage";

const PickerItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("branch"),
    name: z.string(),
    refName: z.string(),
    accessibilityLabel: z.string(),
    divergenceLabel: z.string().optional(),
    committerDate: z.number().optional(),
  }),
  z.object({ kind: z.literal("github-pr"), item: ForgeSearchItemSchema }),
]);

export const WorkspacePlacementSchema = z.object({
  creationId: z.string(),
  sourceDirectory: z.string().optional(),
  composerSetup: WorkspaceDraftTabSetupStorageSchema.optional(),
  target: z.object({ serverId: z.string(), projectId: z.string().nullable() }),
  state: z.object({
    pickerSelection: z.object({
      selectedItem: PickerItemSchema.nullable(),
      allowAutoPrSelection: z.boolean(),
    }),
    manualIsolation: z.enum(["local", "worktree"]).nullable(),
    branch: z.string().nullable(),
    metadata: z.record(z.string(), z.json()),
    existingWorktreePath: z.string().nullable(),
    refActions: z.object({
      branch: z.enum(["branch-off", "checkout"]).optional(),
      "github-pr": z.enum(["branch-off", "checkout"]).optional(),
    }),
  }),
});
export type WorkspacePlacement = z.infer<typeof WorkspacePlacementSchema>;
