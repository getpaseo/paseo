import YAML from "yaml";
import { z } from "zod";
import type { HubTrigger } from "../../hub-client/index.js";

const inputValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const sendableChoiceSchema = z.union([z.string(), z.number(), z.boolean()]);

const rawInputSchema = z.object({
  type: z.enum(["string", "number", "boolean"]),
  required: z.boolean().optional(),
  default: inputValueSchema.optional(),
  choices: z.array(inputValueSchema).optional(),
});

const declaredInputSchema = rawInputSchema.extend({
  name: z.string(),
  choices: z.array(sendableChoiceSchema).optional(),
});

const inputsSchema = z.record(z.string(), rawInputSchema).optional();

const triggerEntrySchema = z.object({ event: z.string() });

// Supports both list shape (`on: [{ event: "manual.run", ... }]`) and map shape (`on: { "manual.run": ... }`).
const workflowDocumentSchema = z.object({
  on: z.union([z.array(triggerEntrySchema), z.record(z.string(), z.unknown())]),
  inputs: inputsSchema,
});

// Hub keeps migrated workflows it cannot express as one run in this shape.
const legacyMultistepSchema = z.object({
  legacy_multistep: z.object({
    trigger: z.object({ on: z.string(), inputs: inputsSchema }),
  }),
});

export type DeclaredInput = z.infer<typeof declaredInputSchema>;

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
      inputs: Object.entries(inputs ?? {}).map(([name, input]) => normalizeInput(name, input)),
    };
  } catch {
    return null;
  }
}

function normalizeInput(name: string, input: z.infer<typeof rawInputSchema>): DeclaredInput {
  const { choices: rawChoices, ...rest } = input;
  const choices = rawChoices?.filter(
    (choice): choice is z.infer<typeof sendableChoiceSchema> => choice !== null,
  );
  return {
    ...rest,
    name,
    ...(choices === undefined ? {} : { choices }),
  };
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
  const manual = Array.isArray(on)
    ? on.some((entry) => entry.event === "manual.run")
    : Object.hasOwn(on, "manual.run");
  return { manual, inputs };
}
