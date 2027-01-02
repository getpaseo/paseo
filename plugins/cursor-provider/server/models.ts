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
  // Match the ACP runtime: prefer effort levels when both a thinking toggle and effort exist.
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

function settingToControl(setting: ProviderSetting): ProviderOptionControl {
  const isFast = setting.id === "fast";
  if (setting.type === "toggle") {
    const control: ProviderOptionControl = {
      type: "toggle",
      key: setting.id,
      label: isFast ? "Fast" : setting.label,
    };
    const description = isFast ? "Cursor fast mode" : setting.description;
    if (description) control.description = description;
    if (isFast) control.icon = "zap";
    return control;
  }
  const control: ProviderOptionControl = {
    type: "select",
    key: setting.id,
    label: isFast ? "Fast" : setting.label,
    choices: setting.options.map((option) => ({ value: option.value, label: option.label })),
  };
  const description = isFast ? "Cursor fast mode" : setting.description;
  if (description) control.description = description;
  if (isFast) control.icon = "zap";
  return control;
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

function readErrorDataMessage(error: object): string {
  if (!("data" in error)) return "";
  const data = error.data;
  if (typeof data !== "object" || data === null || !("message" in data)) return "";
  return typeof data.message === "string" ? data.message : "";
}

function isUnknownConfigOptionError(error: unknown, id: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (!("code" in error) || error.code !== -32602) return false;
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  const combined = `${message} ${readErrorDataMessage(error)}`.toLowerCase();
  const hasUnknown = combined.includes("unknown");
  const hasOption = combined.includes("option");
  const mentionsId = combined.includes(id.toLowerCase());
  return hasUnknown && hasOption && mentionsId;
}

/**
 * Clears saved model/thinking preferences without a native write, and tolerates unsupported saved
 * `fast` values during startup (after any model switch) while keeping live edits and unrelated
 * errors loud.
 */
export async function configureCursorOption(
  change: AcpConfigChange,
  context: AcpConfigureContext,
  isOpening: boolean,
): Promise<"handled" | "pass"> {
  if ((change.target === "model" || change.target === "thinking") && change.value === null) {
    return "handled";
  }
  if (change.target !== "setting" || change.id !== "fast" || !isOpening) {
    return "pass";
  }
  // Send fast unconditionally so a model switch whose reply omits configOptions still applies it.
  try {
    await context.apply(change);
    return "handled";
  } catch (error) {
    if (isUnknownConfigOptionError(error, "fast")) {
      console.error(
        "[acp:cursor] cannot apply ACP setting 'fast' to the current model; using the provider default",
      );
      return "handled";
    }
    throw error;
  }
}
