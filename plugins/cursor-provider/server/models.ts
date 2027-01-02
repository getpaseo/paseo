import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { AcpConfigChange, AcpConfigureContext, AcpRequest } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderModel,
  ProviderOptionControl,
  ProviderSetting,
  ProviderThinkingOption,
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

  return { ...catalog, models };
}

function settingToControl(setting: ProviderSetting): ProviderOptionControl {
  if (setting.id === "fast") {
    if (setting.type === "toggle") {
      return {
        type: "toggle",
        key: "fast",
        label: "Fast",
        description: "Cursor fast mode",
        icon: "zap",
      };
    }
    return {
      type: "select",
      key: "fast",
      label: "Fast",
      description: "Cursor fast mode",
      icon: "zap",
      choices: setting.options.map(({ value, label }) => ({ value, label })),
    };
  }
  if (setting.type === "toggle") {
    return {
      type: "toggle",
      key: setting.id,
      label: setting.label,
      ...(setting.description ? { description: setting.description } : {}),
    };
  }
  return {
    type: "select",
    key: setting.id,
    label: setting.label,
    ...(setting.description ? { description: setting.description } : {}),
    choices: setting.options.map(({ value, label }) => ({ value, label })),
  };
}

/** Exposes Cursor's `fast` mode and any other non-model ACP options via `controls` + `providerOptions`. */
export function toCursorConfigState(state: ProviderConfigState): ProviderConfigState {
  if (state.controls || state.providerOptions) return state;
  const { settings, ...rest } = state;
  if (!settings || settings.length === 0) return rest;

  const controls: ProviderOptionControl[] = settings.map(settingToControl);
  const providerOptions: Record<string, JsonValue> = {};
  for (const setting of settings) {
    providerOptions[setting.id] = setting.value;
  }
  return { ...rest, controls, providerOptions };
}

/** Routes saved boolean `thinking` toggle values when a model advertises both `thinking` and `effort`. */
export async function configureCursorOption(
  change: AcpConfigChange,
  context: AcpConfigureContext,
): Promise<"handled" | "pass"> {
  if (change.target !== "thinking") return "pass";
  if (change.value !== "true" && change.value !== "false") return "pass";
  const current = await context.config.read();
  if (!("thinking" in current) || !("effort" in current)) return "pass";
  await context.config.set("thinking", change.value);
  return "handled";
}
