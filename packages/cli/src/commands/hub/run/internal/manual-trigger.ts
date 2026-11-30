import YAML from "yaml";
import { z } from "zod";
import { HubCommandError } from "../../error.js";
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

const singleRunSchema = z.object({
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

export function readManualTrigger(trigger: HubTrigger): ManualTrigger {
  const { manual, inputs } = readDocument(trigger);
  return {
    name: trigger.name,
    enabled: trigger.enabled,
    manual,
    inputs: Object.entries(inputs ?? {}).map(([name, input]) => Object.assign(input, { name })),
  };
}

export function isRunnable(trigger: ManualTrigger): boolean {
  return trigger.enabled && trigger.manual;
}

function readDocument(trigger: HubTrigger): {
  manual: boolean;
  inputs: z.infer<typeof inputsSchema>;
} {
  try {
    const document: unknown = YAML.parse(trigger.yaml);
    if (trigger.format === "legacy_multistep") {
      const { on, inputs } = legacyMultistepSchema.parse(document).legacy_multistep.trigger;
      return { manual: on === "manual.run", inputs };
    }
    const { on, inputs } = singleRunSchema.parse(document);
    return { manual: Object.hasOwn(on, "manual.run"), inputs };
  } catch {
    throw new HubCommandError(
      "HUB_INVALID_RESPONSE",
      `Hub returned a trigger document this CLI cannot read: ${trigger.name}.`,
    );
  }
}
