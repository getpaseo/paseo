import { z } from "zod";

import { listAvailableEditorTargets, openEditorTarget, openInDefaultApp } from "./registry.js";
import { createEditorTargetRuntime } from "./runtime.js";
import type { EditorTarget, EditorTargetRuntime } from "./target.js";

const EditorTargetListInputSchema = z.object({
  workspacePath: z.string().trim().min(1).optional(),
});

const EditorTargetLaunchInputSchema = z.object({
  editorId: z.string().trim().min(1),
  workspacePath: z.string().trim().min(1),
  filePath: z.string().trim().min(1).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
});

const DefaultAppInputSchema = z.object({
  path: z.string().trim().min(1),
});

export interface EditorTargetHandlers {
  listTargets(payload: unknown): Promise<unknown>;
  openTarget(payload: unknown): Promise<void>;
  openDefaultApp(payload: unknown): Promise<void>;
}

export function createEditorTargetHandlers(
  options: {
    runtime?: EditorTargetRuntime;
    targets?: readonly EditorTarget[];
  } = {},
): EditorTargetHandlers {
  // The runtime caches Windows PATH listings, so sharing one across requests would hide newly installed editors.
  const getRuntime = () => options.runtime ?? createEditorTargetRuntime();

  return {
    async listTargets(payload: unknown) {
      const { workspacePath } = EditorTargetListInputSchema.parse(payload ?? {});
      return listAvailableEditorTargets(getRuntime(), options.targets, { workspacePath });
    },
    async openTarget(payload: unknown) {
      const input = EditorTargetLaunchInputSchema.parse(payload);
      await openEditorTarget(input, getRuntime(), options.targets);
    },
    async openDefaultApp(payload: unknown) {
      const { path } = DefaultAppInputSchema.parse(payload);
      await openInDefaultApp(path, getRuntime());
    },
  };
}
