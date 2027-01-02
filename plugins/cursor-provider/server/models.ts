import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { AcpRequest } from "@getpaseo/plugin/server/acp";
import {
  settingsToOptionState,
  type ProviderCatalog,
  type ProviderConfigState,
  type ProviderModel,
  type ProviderOptionControl,
  type ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const selectChoiceSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullish(),
});

const selectGroupSchema = z.object({
  group: z.string(),
  name: z.string(),
  options: z.array(selectChoiceSchema),
});

const configOptionSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullish(),
    category: z.string().nullish(),
    type: z.literal("select"),
    currentValue: z.string(),
    options: z.array(z.union([selectChoiceSchema, selectGroupSchema])),
  }),
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullish(),
    category: z.string().nullish(),
    type: z.literal("boolean"),
    currentValue: z.boolean(),
  }),
]);

type CursorConfigOption = z.infer<typeof configOptionSchema>;
type CursorSelectOption = Extract<CursorConfigOption, { type: "select" }>;

const cursorModelCatalogSchema = z.object({
  models: z.array(
    z.object({
      value: z.string().min(1),
      name: z.string(),
      configOptions: z.array(configOptionSchema),
    }),
  ),
});

function flattenChoices(option: CursorSelectOption) {
  return option.options.flatMap((entry) => ("group" in entry ? entry.options : [entry]));
}

function selectThoughtLevelOption(
  configOptions: readonly CursorConfigOption[],
): CursorSelectOption | undefined {
  const matching = configOptions.filter(
    (entry): entry is CursorSelectOption =>
      entry.type === "select" && entry.category === "thought_level",
  );
  if (matching.length <= 1) return matching[0];
  // Some models expose both a thinking toggle and an effort selector; show the effort levels.
  const levels = matching.find((option) =>
    flattenChoices(option).some((choice) => choice.value !== "true" && choice.value !== "false"),
  );
  return levels ?? matching[0];
}

function deriveThinkingOptions(configOptions: readonly CursorConfigOption[]): {
  thinkingOptions: ProviderThinkingOption[] | undefined;
  defaultThinkingOptionId: string | undefined;
} {
  const option = selectThoughtLevelOption(configOptions);
  if (!option) {
    return { thinkingOptions: undefined, defaultThinkingOptionId: undefined };
  }
  const thinkingOptions = flattenChoices(option).map((choice) => {
    const entry: ProviderThinkingOption = {
      id: choice.value,
      label: choice.name,
      isDefault: choice.value === option.currentValue,
    };
    if (choice.description) entry.description = choice.description;
    return entry;
  });
  const defaultThinkingOptionId = thinkingOptions.find((choice) => choice.isDefault)?.id;
  return {
    thinkingOptions: thinkingOptions.length > 0 ? thinkingOptions : undefined,
    defaultThinkingOptionId,
  };
}

function hasMethodNotFoundCode(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === -32601;
}

/**
 * Cursor model switches persist CLI preferences even in a probe session, so discovery reads
 * `cursor/list_available_models` instead of switching through models one by one.
 */
export async function discoverCursorModels(
  catalog: ProviderCatalog,
  request: AcpRequest,
): Promise<ProviderCatalog> {
  let response: JsonValue;
  try {
    response = await request("cursor/list_available_models", {});
  } catch (error) {
    if (hasMethodNotFoundCode(error)) {
      throw new Error(
        "Update Cursor CLI: this version does not support cursor/list_available_models.",
        { cause: error },
      );
    }
    throw error;
  }

  const parsed = cursorModelCatalogSchema.parse(response);
  const currentModelId =
    catalog.defaultModel ?? catalog.models.find((model) => model.isDefault)?.id;

  const models: ProviderModel[] = parsed.models.map((model) => {
    const { thinkingOptions, defaultThinkingOptionId } = deriveThinkingOptions(model.configOptions);
    const entry: ProviderModel = {
      id: model.value,
      label: model.name,
      isDefault: model.value === currentModelId,
    };
    if (thinkingOptions) entry.thinkingOptions = thinkingOptions;
    if (defaultThinkingOptionId) entry.defaultThinkingOptionId = defaultThinkingOptionId;
    return entry;
  });

  // Replace the probed model's thinking fields so Auto and models without selectors inherit none.
  return {
    ...catalog,
    models,
    thinkingOptions: undefined,
    defaultThinkingOption: undefined,
  };
}

function specializeFastControl(control: ProviderOptionControl): ProviderOptionControl {
  if (control.key !== "fast") return control;
  return {
    ...control,
    label: "Fast",
    description: "Cursor fast mode",
    icon: "zap",
  };
}

/** Exposes Cursor's `fast` mode and any other non-model ACP options via `controls` + `providerOptions`. */
export function toCursorConfigState(state: ProviderConfigState): ProviderConfigState {
  if (state.controls || state.providerOptions) return state;
  const { settings, ...rest } = state;
  if (!settings || settings.length === 0) return rest;

  const { controls, providerOptions } = settingsToOptionState(settings);
  return { ...rest, controls: controls.map(specializeFastControl), providerOptions };
}
