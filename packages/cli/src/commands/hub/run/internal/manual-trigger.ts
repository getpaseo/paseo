import YAML from "yaml";
import { z } from "zod";
import type { HubTrigger } from "../../hub-client/index.js";

const inputsSchema = z
  .record(
    z.string(),
    z.object({
      type: z.enum(["string", "number", "boolean"]),
      required: z.boolean().optional(),
      default: z.union([z.string(), z.number(), z.boolean()]).optional(),
      choices: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    }),
  )
  .optional();

// Shared by `single_run`, `workflow_v2`, and forward-compatible trigger documents.
const workflowDocumentSchema = z.object({
  on: z.record(z.string(), z.unknown()),
  inputs: inputsSchema,
});

// Hub keeps migrated workflows it cannot express as one run in this shape.
const legacyMultistepSchema = z.object({
  legacy_multistep: z.object({
    trigger: z.object({ on: z.string(), inputs: inputsSchema }),
  }),
});

export type DeclaredInput = NonNullable<z.infer<typeof inputsSchema>>[string] & { name: string };

export interface ManualTrigger {
  name: string;
  enabled: boolean;
  /** Whether the document declares `manual.run`. */
  manual: boolean;
  inputs: DeclaredInput[];
}

/** `null`: a document this CLI cannot read. Hub still decides whether it runs. */
export function readManualTrigger(trigger: HubTrigger): ManualTrigger | null {
  try {
    // Hub's parser follows `<<` merge keys.
    const document: unknown = YAML.parse(trigger.yaml, { merge: true });
    const { manual, inputs } = readDocument(trigger.format, document);
    return {
      name: trigger.name,
      enabled: trigger.enabled,
      manual,
      inputs: Object.entries(inputs ?? {}).map(([name, input]) => Object.assign(input, { name })),
    };
  } catch {
    return null;
  }
}

export function isRunnable(trigger: ManualTrigger): boolean {
  return trigger.enabled && trigger.manual;
}

function readDocument(
  format: HubTrigger["format"],
  document: unknown,
): { manual: boolean; inputs: z.infer<typeof inputsSchema> } {
  if (format === "legacy_multistep") {
    const { on, inputs } = legacyMultistepSchema.parse(document).legacy_multistep.trigger;
    return { manual: on === "manual.run", inputs };
  }
  const { on, inputs } = workflowDocumentSchema.parse(document);
  return { manual: Object.hasOwn(on, "manual.run"), inputs };
}
