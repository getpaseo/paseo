import { z } from "zod";
import type { Logger } from "pino";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

import { DatabaseClosedError, type DaemonDatabase } from "../database/index.js";
import { moveToBackup } from "../file-backup.js";
import {
  AgentFeatureSchema,
  AgentMetricSchema,
  AgentOptionControlSchema,
  AgentStatusSchema,
} from "../messages.js";
import { toStoredAgentRecord } from "./agent-projections.js";
import { importLegacyAgentRecords } from "./agent-storage-legacy.js";
import {
  AgentStorageTable,
  agentStorageSchema,
  encodeAgentRecord,
  isMidTurn,
  type ImportHoldings,
  providerSessionHandles,
  type AgentHead,
  type AgentOrderBatch,
  type AgentOrderQuery,
} from "./agent-storage-table.js";
import type { ManagedAgent } from "./agent-manager.js";
import {
  type AgentCapabilityFlags,
  type AgentMode,
  type AgentSessionConfig,
  type AgentSlashCommand,
} from "./agent-sdk-types.js";
import { AGENT_MODE_OBJECT_SCHEMA } from "./provider-catalog-cache.js";
import { AgentOwnerSchema, type DaemonAgentOwner } from "./agent-owner.js";
import { controlsFromFeatures } from "@getpaseo/protocol/option-controls";
import { foldFeatureValues } from "./option-controls.js";

const SERIALIZABLE_CONFIG_SCHEMA = z
  .object({
    modeId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read-only; folded on parse.
    featureValues: z.record(z.string(), z.unknown()).nullable().optional(),
    providerOptions: z.record(z.string(), z.unknown()).nullable().optional(),
    toolPolicy: z
      .object({
        preapproved: z.array(
          z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("mcp"), server: z.string(), tool: z.string() }).strict(),
            z.object({ kind: z.literal("tool"), name: z.string() }).strict(),
          ]),
        ),
        unmatched: z.enum(["ask", "deny"]).optional(),
        denyMessage: z.string().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    systemPrompt: z.string().nullable().optional(),
    mcpServers: z.record(z.string(), z.any()).nullable().optional(),
  })
  .nullable()
  .optional();

const PERSISTENCE_HANDLE_OBJECT_SCHEMA = z.object({
  provider: z.string(),
  sessionId: z.string(),
  nativeHandle: z.any().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
});

const STORED_CAPABILITY_FLAGS_SCHEMA: z.ZodType<AgentCapabilityFlags> = z
  .object({
    supportsStreaming: z.boolean(),
    supportsSessionPersistence: z.boolean(),
    supportsSessionListing: z.boolean().optional(),
    supportsDynamicModes: z.boolean(),
    supportsMcpServers: z.boolean(),
    supportsHttpMcpServers: z.boolean().optional(),
    supportsNativePaseoTools: z.boolean().optional(),
    supportsAppendSystemPrompt: z.boolean().optional(),
    supportsReasoningStream: z.boolean(),
    supportsToolInvocations: z.boolean(),
    supportsRewindConversation: z.boolean().optional(),
    supportsRewindFiles: z.boolean().optional(),
    supportsRewindBoth: z.boolean().optional(),
  })
  .catchall(z.boolean().optional());

const STORED_AGENT_MODE_SCHEMA: z.ZodType<AgentMode> = AGENT_MODE_OBJECT_SCHEMA;

const STORED_AGENT_SLASH_COMMAND_SCHEMA: z.ZodType<AgentSlashCommand> = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string(),
  kind: z.enum(["command", "skill"]).optional().catch("command"),
});

const PERSISTENCE_HANDLE_SCHEMA = PERSISTENCE_HANDLE_OBJECT_SCHEMA.nullable().optional();

const RAW_STORED_AGENT_SCHEMA = z.object({
  id: z.string(),
  provider: z.string(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastActivityAt: z.string().optional(),
  lastUserMessageAt: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  labels: z.record(z.string(), z.string()).default({}),
  metadata: z.record(z.string(), z.custom<JsonValue>()).default({}),
  lastStatus: AgentStatusSchema.default("closed"),
  resumeOnStartup: z.boolean().optional(),
  lastModeId: z.string().nullable().optional(),
  config: SERIALIZABLE_CONFIG_SCHEMA,
  launchEnv: z.record(z.string(), z.string()).optional(),
  runtimeInfo: z
    .object({
      provider: z.string(),
      sessionId: z.string().nullable(),
      model: z.string().nullable().optional(),
      thinkingOptionId: z.string().nullable().optional(),
      modeId: z.string().nullable().optional(),
      extra: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  controls: z.array(AgentOptionControlSchema).optional(),
  // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Read-only; becomes controls.
  features: z.array(AgentFeatureSchema).optional(),
  lastCapabilities: STORED_CAPABILITY_FLAGS_SCHEMA.optional().catch(undefined),
  lastAvailableModes: z.array(STORED_AGENT_MODE_SCHEMA).optional().catch(undefined),
  lastCommands: z.array(STORED_AGENT_SLASH_COMMAND_SCHEMA).nullable().optional().catch(undefined),
  persistence: PERSISTENCE_HANDLE_SCHEMA,
  previousSessions: z.array(PERSISTENCE_HANDLE_OBJECT_SCHEMA).optional(),
  sessionMetrics: z.array(AgentMetricSchema).optional(),
  lastError: z.string().nullable().optional(),
  lastSettledTurnId: z.string().nullable().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
  attentionTimestamp: z.string().nullable().optional(),
  internal: z.boolean().optional(),
  background: z.boolean().optional(),
  archivedAt: z.string().nullable().optional(),
  /** Queued message IDs cleared by an archive whose durable store removal is not yet confirmed. */
  archivedQueueIds: z.array(z.string().min(1)).optional(),
  owner: AgentOwnerSchema.optional(),
});

export type SerializableAgentConfig = Pick<
  AgentSessionConfig,
  | "modeId"
  | "model"
  | "thinkingOptionId"
  | "providerOptions"
  | "toolPolicy"
  | "systemPrompt"
  | "mcpServers"
>;

type RawStoredAgentRecord = z.infer<typeof RAW_STORED_AGENT_SCHEMA>;
type RawStoredAgentConfig = NonNullable<RawStoredAgentRecord["config"]>;

/** Records carry `providerOptions` and `controls` only; legacy fields are folded when read. */
export type StoredAgentRecord = Omit<RawStoredAgentRecord, "config" | "features"> & {
  config?: Omit<RawStoredAgentConfig, "featureValues"> | null;
};

// COMPAT(daemonOwnedToolPolicy): added in v0.21.0, remove after 2027-06-08.
// A daemon-owned agent stored without `unmatched` was refused everything it had not been granted.
function foldDaemonOwnedToolPolicy(record: RawStoredAgentRecord): RawStoredAgentRecord["config"] {
  const { config, owner } = record;
  if (owner?.kind !== "daemon" || config?.toolPolicy?.unmatched) return config;
  return {
    ...config,
    toolPolicy: { preapproved: [], ...config?.toolPolicy, unmatched: "deny" },
  };
}

// COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
function foldLegacyRecordFields(record: RawStoredAgentRecord): StoredAgentRecord {
  const { features, config: _config, controls, ...rest } = record;
  const config = foldDaemonOwnedToolPolicy(record);
  return {
    ...rest,
    ...(config ? { config: foldFeatureValues(config) } : { config }),
    ...((controls ?? features) ? { controls: controls ?? controlsFromFeatures(features) } : {}),
  };
}

const STORED_AGENT_SCHEMA = RAW_STORED_AGENT_SCHEMA.transform(foldLegacyRecordFields);

export { agentStorageSchema, isMidTurn, providerSessionHandles };
export type {
  AgentHead,
  AgentListRow,
  AgentOrderKey,
  AgentOrderPosition,
  AgentOrderQuery,
} from "./agent-storage-table.js";

const INVALID = Symbol("invalid");
type StoredToolPolicy = NonNullable<NonNullable<RawStoredAgentConfig["toolPolicy"]>>;
type StoredRuntimeInfo = NonNullable<RawStoredAgentRecord["runtimeInfo"]>;
type StoredOptionControl = NonNullable<RawStoredAgentRecord["controls"]>[number];
type StoredFeature = NonNullable<RawStoredAgentRecord["features"]>[number];
type StoredMetric = NonNullable<RawStoredAgentRecord["sessionMetrics"]>[number];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringRecord(value: unknown): Record<string, string> | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  const keys = Object.keys(value);
  const out: Record<string, string> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key === "__proto__") return INVALID;
    const entry = value[key];
    if (typeof entry !== "string") return INVALID;
    out[key] = entry;
  }
  return out;
}

function validateUnknownRecord(value: unknown): Record<string, unknown> | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  const keys = Object.keys(value);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key === "__proto__") return INVALID;
    out[key] = value[key];
  }
  return out;
}

function assignOptionalString(
  out: Record<string, unknown>,
  src: Record<string, unknown>,
  key: string,
): boolean {
  const val = src[key];
  if (val !== undefined) {
    if (typeof val !== "string") return false;
    out[key] = val;
  } else if (key in src) {
    out[key] = undefined;
  }
  return true;
}

function assignOptionalNullableString(
  out: Record<string, unknown>,
  src: Record<string, unknown>,
  key: string,
): boolean {
  const val = src[key];
  if (val !== undefined) {
    if (val !== null && typeof val !== "string") return false;
    out[key] = val;
  } else if (key in src) {
    out[key] = undefined;
  }
  return true;
}

function assignOptionalBoolean(
  out: Record<string, unknown>,
  src: Record<string, unknown>,
  key: string,
): boolean {
  const val = src[key];
  if (val !== undefined) {
    if (typeof val !== "boolean") return false;
    out[key] = val;
  } else if (key in src) {
    out[key] = undefined;
  }
  return true;
}

function assignOptionalNullableRecord(
  out: Record<string, unknown>,
  src: Record<string, unknown>,
  key: string,
): boolean {
  const val = src[key];
  if (val === null) {
    out[key] = null;
  } else if (val !== undefined) {
    const validated = validateUnknownRecord(val);
    if (validated === INVALID) return false;
    out[key] = validated;
  } else if (key in src) {
    out[key] = undefined;
  }
  return true;
}

function assignOptionalUnknownRecord(
  out: Record<string, unknown>,
  src: Record<string, unknown>,
  key: string,
): boolean {
  const val = src[key];
  if (val !== undefined) {
    const validated = validateUnknownRecord(val);
    if (validated === INVALID) return false;
    out[key] = validated;
  } else if (key in src) {
    out[key] = undefined;
  }
  return true;
}

function isAgentStatus(value: unknown): value is RawStoredAgentRecord["lastStatus"] {
  return (
    value === "initializing" ||
    value === "idle" ||
    value === "running" ||
    value === "error" ||
    value === "closed"
  );
}

function validatePersistenceHandleObject(value: unknown): StoredPersistenceHandle | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  const { provider, sessionId } = value;
  if (typeof provider !== "string" || typeof sessionId !== "string") return INVALID;
  const out: StoredPersistenceHandle = { provider, sessionId };
  if (value.nativeHandle !== undefined) out.nativeHandle = value.nativeHandle;
  else if ("nativeHandle" in value) out.nativeHandle = undefined;
  if (!assignOptionalUnknownRecord(out, value, "metadata")) return INVALID;
  return out;
}

function validatePersistenceHandleArray(
  value: unknown,
): StoredPersistenceHandle[] | typeof INVALID {
  if (!Array.isArray(value)) return INVALID;
  const out: StoredPersistenceHandle[] = [];
  for (let i = 0; i < value.length; i++) {
    const validated = validatePersistenceHandleObject(value[i]);
    if (validated === INVALID) return INVALID;
    out.push(validated);
  }
  return out;
}

function validatePreapprovedEntry(
  entry: unknown,
): StoredToolPolicy["preapproved"][number] | typeof INVALID {
  if (!isPlainRecord(entry)) return INVALID;
  const entryKeys = Object.keys(entry);
  if (entry.kind === "mcp") {
    if (entryKeys.length !== 3) return INVALID;
    if (typeof entry.server !== "string" || typeof entry.tool !== "string") return INVALID;
    return { kind: "mcp", server: entry.server, tool: entry.tool };
  }
  if (entry.kind === "tool") {
    if (entryKeys.length !== 2) return INVALID;
    if (typeof entry.name !== "string") return INVALID;
    return { kind: "tool", name: entry.name };
  }
  return INVALID;
}

function validateToolPolicy(value: unknown): StoredToolPolicy | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key !== "preapproved" && key !== "unmatched" && key !== "denyMessage") return INVALID;
  }
  if (!Array.isArray(value.preapproved)) return INVALID;
  const outPreapproved: StoredToolPolicy["preapproved"] = [];
  for (let i = 0; i < value.preapproved.length; i++) {
    const validated = validatePreapprovedEntry(value.preapproved[i]);
    if (validated === INVALID) return INVALID;
    outPreapproved.push(validated);
  }
  const out: StoredToolPolicy = { preapproved: outPreapproved };
  const { unmatched } = value;
  if (unmatched !== undefined) {
    if (unmatched !== "ask" && unmatched !== "deny") return INVALID;
    out.unmatched = unmatched;
  } else if ("unmatched" in value) {
    out.unmatched = undefined;
  }
  if (!assignOptionalString(out, value, "denyMessage")) return INVALID;
  return out;
}

function validateSerializableConfig(value: unknown):
  | {
      config: Omit<RawStoredAgentConfig, "featureValues">;
      featureValues: Record<string, unknown> | null;
    }
  | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  const out: Omit<RawStoredAgentConfig, "featureValues"> = {};
  if (
    !assignOptionalNullableString(out, value, "modeId") ||
    !assignOptionalNullableString(out, value, "model") ||
    !assignOptionalNullableString(out, value, "thinkingOptionId") ||
    !assignOptionalNullableString(out, value, "systemPrompt") ||
    !assignOptionalNullableRecord(out, value, "providerOptions") ||
    !assignOptionalNullableRecord(out, value, "mcpServers")
  ) {
    return INVALID;
  }

  let validatedFeatureValues: Record<string, unknown> | null = null;
  if (value.featureValues !== undefined && value.featureValues !== null) {
    const validated = validateUnknownRecord(value.featureValues);
    if (validated === INVALID) return INVALID;
    validatedFeatureValues = validated;
  }

  if (value.toolPolicy === null) {
    out.toolPolicy = null;
  } else if (value.toolPolicy !== undefined) {
    const validated = validateToolPolicy(value.toolPolicy);
    if (validated === INVALID) return INVALID;
    out.toolPolicy = validated;
  } else if ("toolPolicy" in value) {
    out.toolPolicy = undefined;
  }

  return { config: out, featureValues: validatedFeatureValues };
}

function validateRuntimeInfo(value: unknown): StoredRuntimeInfo | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  const { provider, sessionId } = value;
  if (typeof provider !== "string") return INVALID;
  if (sessionId !== null && typeof sessionId !== "string") return INVALID;
  const out: StoredRuntimeInfo = { provider, sessionId };
  if (
    !assignOptionalNullableString(out, value, "model") ||
    !assignOptionalNullableString(out, value, "thinkingOptionId") ||
    !assignOptionalNullableString(out, value, "modeId") ||
    !assignOptionalUnknownRecord(out, value, "extra")
  ) {
    return INVALID;
  }
  return out;
}

function validateControlChoice(
  choice: unknown,
): Extract<StoredOptionControl, { type: "select" }>["choices"][number] | typeof INVALID {
  if (!isPlainRecord(choice)) return INVALID;
  if (typeof choice.value !== "string" || typeof choice.label !== "string") return INVALID;
  const outChoice: Extract<StoredOptionControl, { type: "select" }>["choices"][number] = {
    value: choice.value,
    label: choice.label,
  };
  if (!assignOptionalString(outChoice, choice, "description")) return INVALID;
  return outChoice;
}

function assignDescriptorFields(
  out: Record<string, unknown>,
  item: Record<string, unknown>,
): boolean {
  return (
    assignOptionalString(out, item, "description") &&
    assignOptionalString(out, item, "tooltip") &&
    assignOptionalString(out, item, "icon")
  );
}

function assignDesktopTrigger(
  out: { desktopTrigger?: "icon" | "label" },
  item: Record<string, unknown>,
): boolean {
  const { desktopTrigger } = item;
  if (desktopTrigger !== undefined) {
    if (desktopTrigger !== "icon" && desktopTrigger !== "label") return false;
    out.desktopTrigger = desktopTrigger;
  } else if ("desktopTrigger" in item) {
    out.desktopTrigger = undefined;
  }
  return true;
}

function validateControlItem(item: unknown): StoredOptionControl | typeof INVALID {
  if (!isPlainRecord(item)) return INVALID;
  const { type, key, label } = item;
  if (typeof key !== "string" || typeof label !== "string") return INVALID;

  if (type === "toggle") {
    const control: Extract<StoredOptionControl, { type: "toggle" }> = {
      type: "toggle",
      key,
      label,
    };
    if (
      !assignDescriptorFields(control, item) ||
      !assignOptionalBoolean(control, item, "defaultValue")
    ) {
      return INVALID;
    }
    return control;
  }
  if (type !== "select" || !Array.isArray(item.choices)) return INVALID;
  const outChoices: Extract<StoredOptionControl, { type: "select" }>["choices"] = [];
  for (let j = 0; j < item.choices.length; j++) {
    const validatedChoice = validateControlChoice(item.choices[j]);
    if (validatedChoice === INVALID) return INVALID;
    outChoices.push(validatedChoice);
  }
  const control: Extract<StoredOptionControl, { type: "select" }> = {
    type: "select",
    key,
    label,
    choices: outChoices,
  };
  if (
    !assignDesktopTrigger(control, item) ||
    !assignDescriptorFields(control, item) ||
    !assignOptionalString(control, item, "defaultValue")
  ) {
    return INVALID;
  }
  return control;
}

function validateControls(value: unknown): StoredOptionControl[] | typeof INVALID {
  if (!Array.isArray(value)) return INVALID;
  const out: StoredOptionControl[] = [];
  for (let i = 0; i < value.length; i++) {
    const validated = validateControlItem(value[i]);
    if (validated === INVALID) return INVALID;
    out.push(validated);
  }
  return out;
}

function validateFeatureOption(
  option: unknown,
): Extract<StoredFeature, { type: "select" }>["options"][number] | typeof INVALID {
  if (!isPlainRecord(option)) return INVALID;
  if (typeof option.id !== "string" || typeof option.label !== "string") return INVALID;
  const outOption: Extract<StoredFeature, { type: "select" }>["options"][number] = {
    id: option.id,
    label: option.label,
  };
  if (
    !assignOptionalString(outOption, option, "description") ||
    !assignOptionalBoolean(outOption, option, "isDefault") ||
    !assignOptionalUnknownRecord(outOption, option, "metadata")
  ) {
    return INVALID;
  }
  return outOption;
}

function validateFeatureItem(item: unknown): StoredFeature | typeof INVALID {
  if (!isPlainRecord(item)) return INVALID;
  const { type, id, label } = item;
  if (typeof id !== "string" || typeof label !== "string") return INVALID;

  if (type === "toggle") {
    if (typeof item.value !== "boolean") return INVALID;
    const feature: Extract<StoredFeature, { type: "toggle" }> = {
      type: "toggle",
      id,
      label,
      value: item.value,
    };
    return assignDescriptorFields(feature, item) ? feature : INVALID;
  }
  if (type !== "select" || !Array.isArray(item.options)) return INVALID;
  if (item.value !== null && typeof item.value !== "string") return INVALID;
  const outOptions: Extract<StoredFeature, { type: "select" }>["options"] = [];
  for (let j = 0; j < item.options.length; j++) {
    const validatedOption = validateFeatureOption(item.options[j]);
    if (validatedOption === INVALID) return INVALID;
    outOptions.push(validatedOption);
  }
  const feature: Extract<StoredFeature, { type: "select" }> = {
    type: "select",
    id,
    label,
    value: item.value,
    options: outOptions,
  };
  if (!assignDesktopTrigger(feature, item) || !assignDescriptorFields(feature, item)) {
    return INVALID;
  }
  return feature;
}

function validateFeatures(value: unknown): StoredFeature[] | typeof INVALID {
  if (!Array.isArray(value)) return INVALID;
  const out: StoredFeature[] = [];
  for (let i = 0; i < value.length; i++) {
    const validated = validateFeatureItem(value[i]);
    if (validated === INVALID) return INVALID;
    out.push(validated);
  }
  return out;
}

function validateSessionMetrics(value: unknown): StoredMetric[] | typeof INVALID {
  if (!Array.isArray(value)) return INVALID;
  const out: StoredMetric[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!isPlainRecord(item)) return INVALID;
    const { label, value: metricValue, tone } = item;
    if (typeof label !== "string" || typeof metricValue !== "string") return INVALID;
    const metric: StoredMetric = { label, value: metricValue };
    if (tone !== undefined) {
      if (tone !== "default" && tone !== "ok" && tone !== "warning" && tone !== "danger") {
        return INVALID;
      }
      metric.tone = tone;
    } else if ("tone" in item) {
      metric.tone = undefined;
    }
    out.push(metric);
  }
  return out;
}

function validateOwner(value: unknown): DaemonAgentOwner | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;
  if (
    value.kind !== "daemon" ||
    typeof value.daemonId !== "string" ||
    typeof value.executionId !== "string"
  ) {
    return INVALID;
  }
  return { kind: "daemon", daemonId: value.daemonId, executionId: value.executionId };
}

function assignAgentScalarOptionalFields(
  out: Record<string, unknown>,
  value: Record<string, unknown>,
): boolean {
  if (
    !assignOptionalString(out, value, "workspaceId") ||
    !assignOptionalString(out, value, "lastActivityAt") ||
    !assignOptionalNullableString(out, value, "lastUserMessageAt") ||
    !assignOptionalNullableString(out, value, "title") ||
    !assignOptionalBoolean(out, value, "resumeOnStartup") ||
    !assignOptionalNullableString(out, value, "lastModeId") ||
    !assignOptionalNullableString(out, value, "lastError") ||
    !assignOptionalBoolean(out, value, "requiresAttention") ||
    !assignOptionalNullableString(out, value, "attentionTimestamp") ||
    !assignOptionalBoolean(out, value, "internal") ||
    !assignOptionalBoolean(out, value, "background") ||
    !assignOptionalNullableString(out, value, "archivedAt")
  ) {
    return false;
  }
  const { attentionReason } = value;
  if (attentionReason !== undefined) {
    if (
      attentionReason !== null &&
      attentionReason !== "finished" &&
      attentionReason !== "error" &&
      attentionReason !== "permission"
    ) {
      return false;
    }
    out.attentionReason = attentionReason;
  } else if ("attentionReason" in value) {
    out.attentionReason = undefined;
  }
  return true;
}

function assignAgentNestedOptionalFields(
  out: StoredAgentRecord,
  value: Record<string, unknown>,
): boolean {
  if (value.launchEnv !== undefined) {
    const validated = validateStringRecord(value.launchEnv);
    if (validated === INVALID) return false;
    out.launchEnv = validated;
  } else if ("launchEnv" in value) {
    out.launchEnv = undefined;
  }
  if (value.runtimeInfo !== undefined) {
    const validated = validateRuntimeInfo(value.runtimeInfo);
    if (validated === INVALID) return false;
    out.runtimeInfo = validated;
  } else if ("runtimeInfo" in value) {
    out.runtimeInfo = undefined;
  }
  if (value.persistence === null) {
    out.persistence = null;
  } else if (value.persistence !== undefined) {
    const validated = validatePersistenceHandleObject(value.persistence);
    if (validated === INVALID) return false;
    out.persistence = validated;
  } else if ("persistence" in value) {
    out.persistence = undefined;
  }
  if (value.previousSessions !== undefined) {
    const validated = validatePersistenceHandleArray(value.previousSessions);
    if (validated === INVALID) return false;
    out.previousSessions = validated;
  } else if ("previousSessions" in value) {
    out.previousSessions = undefined;
  }
  if (value.sessionMetrics !== undefined) {
    const validated = validateSessionMetrics(value.sessionMetrics);
    if (validated === INVALID) return false;
    out.sessionMetrics = validated;
  } else if ("sessionMetrics" in value) {
    out.sessionMetrics = undefined;
  }
  return true;
}

function assignAgentConfigAndControls(
  out: StoredAgentRecord,
  value: Record<string, unknown>,
  validatedOwner: DaemonAgentOwner | undefined,
): boolean {
  let configOut: Omit<RawStoredAgentConfig, "featureValues"> | null | undefined;
  let featureValues: Record<string, unknown> | null = null;
  if (value.config === null) {
    configOut = null;
  } else if (value.config !== undefined) {
    const validatedConfig = validateSerializableConfig(value.config);
    if (validatedConfig === INVALID) return false;
    configOut = validatedConfig.config;
    featureValues = validatedConfig.featureValues;
  }

  if (validatedOwner?.kind === "daemon" && !configOut?.toolPolicy?.unmatched) {
    configOut = {
      ...configOut,
      toolPolicy: { preapproved: [], ...configOut?.toolPolicy, unmatched: "deny" },
    };
  }
  if (configOut && featureValues && Object.keys(featureValues).length > 0) {
    configOut = {
      ...configOut,
      providerOptions: { ...featureValues, ...configOut.providerOptions },
    };
  }
  out.config = configOut;

  let validatedControls: StoredOptionControl[] | undefined;
  if (value.controls !== undefined) {
    const validated = validateControls(value.controls);
    if (validated === INVALID) return false;
    validatedControls = validated;
  }
  let validatedFeatures: StoredFeature[] | undefined;
  if (value.features !== undefined) {
    const validated = validateFeatures(value.features);
    if (validated === INVALID) return false;
    validatedFeatures = validated;
  }
  if (validatedControls !== undefined) {
    out.controls = validatedControls;
  } else if (validatedFeatures !== undefined) {
    out.controls = controlsFromFeatures(validatedFeatures);
  }
  return true;
}

const HAND_VALIDATED_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "provider",
  "cwd",
  "createdAt",
  "updatedAt",
  "labels",
  "metadata",
  "lastStatus",
  "owner",
  "workspaceId",
  "lastActivityAt",
  "lastUserMessageAt",
  "title",
  "resumeOnStartup",
  "lastModeId",
  "lastError",
  "requiresAttention",
  "attentionReason",
  "attentionTimestamp",
  "internal",
  "background",
  "archivedAt",
  "launchEnv",
  "runtimeInfo",
  "persistence",
  "previousSessions",
  "sessionMetrics",
  "config",
  "controls",
  "features",
]);

/** Every other stored field goes through its own schema, so a new field is never dropped. */
const SCHEMA_VALIDATED_FIELDS = Object.entries(RAW_STORED_AGENT_SCHEMA.shape).filter(
  ([key]) => !HAND_VALIDATED_FIELDS.has(key),
);

function assignSchemaValidatedFields(
  out: Record<string, unknown>,
  value: Record<string, unknown>,
): boolean {
  for (const [key, schema] of SCHEMA_VALIDATED_FIELDS) {
    if (!(key in value)) continue;
    const parsed = schema.safeParse(value[key]);
    if (!parsed.success) return false;
    out[key] = parsed.data;
  }
  return true;
}

function parseStoredAgentRecordFast(value: unknown): StoredAgentRecord | typeof INVALID {
  if (!isPlainRecord(value)) return INVALID;

  const { id, provider, cwd, createdAt, updatedAt } = value;
  if (
    typeof id !== "string" ||
    typeof provider !== "string" ||
    typeof cwd !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string"
  ) {
    return INVALID;
  }

  const labels = value.labels === undefined ? {} : validateStringRecord(value.labels);
  if (labels === INVALID) return INVALID;

  const metadata = value.metadata === undefined ? {} : validateUnknownRecord(value.metadata);
  if (metadata === INVALID) return INVALID;

  const lastStatus = value.lastStatus === undefined ? "closed" : value.lastStatus;
  if (!isAgentStatus(lastStatus)) return INVALID;

  const out: StoredAgentRecord = {
    id,
    provider,
    cwd,
    createdAt,
    updatedAt,
    labels,
    metadata: metadata as Record<string, JsonValue>,
    lastStatus,
  };

  let validatedOwner: DaemonAgentOwner | undefined;
  if (value.owner !== undefined) {
    const validated = validateOwner(value.owner);
    if (validated === INVALID) return INVALID;
    validatedOwner = validated;
    out.owner = validated;
  } else if ("owner" in value) {
    out.owner = undefined;
  }

  if (
    !assignAgentScalarOptionalFields(out, value) ||
    !assignAgentNestedOptionalFields(out, value) ||
    !assignSchemaValidatedFields(out, value) ||
    !assignAgentConfigAndControls(out, value, validatedOwner)
  ) {
    return INVALID;
  }
  return out;
}

export function parseStoredAgentRecord(value: unknown): StoredAgentRecord {
  const parsed = parseStoredAgentRecordFast(value);
  return parsed === INVALID ? STORED_AGENT_SCHEMA.parse(value) : parsed;
}

type StoredPersistenceHandle = z.infer<typeof PERSISTENCE_HANDLE_OBJECT_SCHEMA>;

/** Appends a prior persistence handle to `previousSessions`, deduplicating by provider + id. */
export function appendUniquePreviousSession(
  previousSessions: readonly StoredPersistenceHandle[] | undefined,
  handle: StoredPersistenceHandle | null | undefined,
): StoredPersistenceHandle[] | undefined {
  const existing = previousSessions ? [...previousSessions] : [];
  if (!handle) return existing.length > 0 ? existing : undefined;
  const alreadyPresent = existing.some(
    (entry) =>
      entry.provider === handle.provider &&
      entry.sessionId === handle.sessionId &&
      entry.nativeHandle === handle.nativeHandle,
  );
  if (!alreadyPresent) existing.push(handle);
  return existing;
}

function resolveSnapshotFields(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null | undefined,
  overrides: {
    hasTitleOverride: boolean;
    hasInternalOverride: boolean;
    options?: { title?: string | null; internal?: boolean };
  },
) {
  const title = overrides.hasTitleOverride
    ? (overrides.options?.title ?? null)
    : (existing?.title ?? null);
  const internal = overrides.hasInternalOverride
    ? overrides.options?.internal
    : (agent.internal ?? existing?.internal);
  return { title, createdAt: existing?.createdAt, internal };
}

/** Drops persisted session truth (`lastCapabilities`, `lastAvailableModes`, `lastCommands`). */
export function clearPersistedSessionTruth(record: StoredAgentRecord): StoredAgentRecord {
  const {
    lastCapabilities: _lastCapabilities,
    lastAvailableModes: _lastAvailableModes,
    lastCommands: _lastCommands,
    ...rest
  } = record;
  return rest;
}

function preserveSameProviderSessionTruth(
  record: StoredAgentRecord,
  existing: StoredAgentRecord | null | undefined,
): void {
  if (!existing || existing.provider !== record.provider) return;
  if (record.lastCapabilities === undefined && existing.lastCapabilities !== undefined) {
    record.lastCapabilities = existing.lastCapabilities;
  }
  if (record.lastAvailableModes === undefined && existing.lastAvailableModes !== undefined) {
    record.lastAvailableModes = existing.lastAvailableModes;
  }
  if (record.lastCommands === undefined && existing.lastCommands !== undefined) {
    record.lastCommands = existing.lastCommands;
  }
}

function mergeStoredAgentSnapshot(
  agent: ManagedAgent,
  existing: StoredAgentRecord | null | undefined,
  overrides: {
    hasTitleOverride: boolean;
    hasInternalOverride: boolean;
    hasPreviousSessionsOverride: boolean;
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: StoredPersistenceHandle[];
    };
  },
): StoredAgentRecord {
  const record = toStoredAgentRecord(agent, resolveSnapshotFields(agent, existing, overrides));
  preserveSameProviderSessionTruth(record, existing);
  if (existing && existing.archivedAt !== undefined) {
    record.archivedAt = existing.archivedAt;
  }
  if (existing?.archivedQueueIds?.length) {
    record.archivedQueueIds = [...existing.archivedQueueIds];
  }
  if (existing?.background) {
    record.background = true;
  }
  if (!record.lastSettledTurnId && existing?.lastSettledTurnId) {
    record.lastSettledTurnId = existing.lastSettledTurnId;
  }
  const previousSessions = overrides.hasPreviousSessionsOverride
    ? overrides.options?.previousSessions
    : existing?.previousSessions;
  if (previousSessions && previousSessions.length > 0) {
    record.previousSessions = previousSessions;
  }
  record.resumeOnStartup = stillOwesResume(existing, agent.lifecycle);
  return record;
}

/** A turn that ends owes no resume. Opening a stored agent also reaches idle, without a turn. */
function stillOwesResume(
  existing: StoredAgentRecord | null | undefined,
  lifecycle: ManagedAgent["lifecycle"],
): boolean {
  const turnEnded =
    existing?.lastStatus === "running" && (lifecycle === "idle" || lifecycle === "error");
  return Boolean(existing?.resumeOnStartup) && !turnEnded;
}

export interface AgentRecordChange {
  /** Null when the record is new. */
  previous: StoredAgentRecord | null;
  /** Null when the record was removed. */
  next: StoredAgentRecord | null;
}

export type AgentRecordChangeListener = (change: AgentRecordChange) => void;

export interface AgentStorageOptions {
  /** Opened with `agentStorageSchema`. The caller closes it. */
  database: DaemonDatabase;
}

/**
 * Agent records in SQLite. Only unarchived records are held in memory; archived ones are read when
 * asked for, so memory and boot time do not grow with the history.
 */
export class AgentStorage {
  private readonly recordChangeListeners = new Set<AgentRecordChangeListener>();
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly deleting = new Set<string>();
  /** Unarchived records. */
  private readonly active = new Map<string, StoredAgentRecord>();
  private readonly activeIdsByWorkspace = new Map<string, Set<string>>();
  private readonly database: DaemonDatabase;
  private table: AgentStorageTable | null = null;
  private loadPromise: Promise<AgentStorageTable> | null = null;
  private readonly logger: Logger;

  /** `baseDir` holds the JSON records that are imported on the first start with SQLite. */
  constructor(
    private readonly baseDir: string,
    logger: Logger,
    options: AgentStorageOptions,
  ) {
    this.logger = logger.child({ module: "agent", component: "agent-storage" });
    this.database = options.database;
  }

  async initialize(): Promise<void> {
    await this.load();
  }

  /**
   * Called after a record is stored or removed, once the cache holds the change. Runs on every
   * write, including each snapshot of a streaming agent, so a listener must stay cheap. A
   * listener that throws is logged and does not fail the write.
   */
  onRecordChange(listener: AgentRecordChangeListener): () => void {
    this.recordChangeListeners.add(listener);
    return () => {
      this.recordChangeListeners.delete(listener);
    };
  }

  private emitRecordChange(change: AgentRecordChange): void {
    for (const listener of Array.from(this.recordChangeListeners)) {
      try {
        listener(change);
      } catch (error) {
        const agentId = change.next?.id ?? change.previous?.id;
        this.logger.error({ err: error, agentId }, "Agent record change listener failed");
      }
    }
  }

  /** Reads every archived record. Prefer a narrower query. */
  async listAll(): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(table.readAll());
  }

  async listActive(options?: { includeArchived?: boolean }): Promise<StoredAgentRecord[]> {
    if (options?.includeArchived) return this.listAll();
    await this.load();
    return Array.from(this.active.values());
  }

  /** A batch of agents in order, without reading their records. `get` reads one. */
  async listOrdered(query: AgentOrderQuery): Promise<AgentOrderBatch> {
    const table = await this.load();
    return table.readOrdered(query);
  }

  /** Archived records that still say a turn was under way, for startup to close. */
  async listArchivedMidTurn(): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(table.readArchivedMidTurn());
  }

  async countAll(): Promise<number> {
    const table = await this.load();
    return table.count();
  }

  async listByWorkspaces(
    workspaceIds: Iterable<string>,
    options?: { includeArchived?: boolean },
  ): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    const selected = Array.from(new Set(workspaceIds));
    if (options?.includeArchived) return this.preferCached(table.readByWorkspaces(selected));
    return selected.flatMap((workspaceId) =>
      Array.from(this.activeIdsByWorkspace.get(workspaceId) ?? [], (id) => this.active.get(id)!),
    );
  }

  /** The agents of `workspaceIds`, archived too, without reading their records. */
  async listHeadsByWorkspaces(workspaceIds: Iterable<string>): Promise<AgentHead[]> {
    const table = await this.load();
    return table.readHeadsByWorkspaces(Array.from(new Set(workspaceIds)));
  }

  async listByWorkspace(workspaceId: string): Promise<StoredAgentRecord[]> {
    return this.listByWorkspaces([workspaceId], { includeArchived: true });
  }

  /** Includes archived records, to give them a workspace. */
  async listWithoutWorkspaceId(): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(table.readWithoutWorkspaceId());
  }

  async lastUserMessageAtByWorkspace(
    workspaceIds?: Iterable<string>,
    options?: { excludeAgentIds?: Iterable<string> },
  ): Promise<ReadonlyMap<string, string>> {
    const table = await this.load();
    return table.readLastUserMessageTimes({
      workspaceIds: workspaceIds && Array.from(workspaceIds),
      excludeAgentIds: Array.from(options?.excludeAgentIds ?? []),
    });
  }

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    const table = await this.load();
    return this.read(table, agentId);
  }

  /** A synchronous read, or undefined when the database is not loaded or has closed. */
  peekSync(agentId: string): StoredAgentRecord | null | undefined {
    if (!this.table) return undefined;
    try {
      return this.read(this.table, agentId);
    } catch (error) {
      if (error instanceof DatabaseClosedError) return undefined;
      throw error;
    }
  }

  async listByProviderSession(
    provider: string | readonly string[],
    providerHandleId: string,
    options?: { includePreviousSessions?: boolean },
  ): Promise<StoredAgentRecord[]> {
    const table = await this.load();
    return this.preferCached(
      table.readByProviderSession({
        providers: typeof provider === "string" ? [provider] : provider,
        sessionId: providerHandleId,
        includePreviousSessions: options?.includePreviousSessions === true,
      }),
    );
  }

  /**
   * The provider sessions stored agents keep out of the import picker, and which of `agentIds` it
   * offers again.
   */
  async readImportHoldings(agentIds: readonly string[]): Promise<ImportHoldings> {
    const table = await this.load();
    return table.readImportHoldings(agentIds);
  }

  /** Ids of agents that are not internal and start with `prefix`. */
  async listIdsByPrefix(prefix: string, options?: { ignoreCase?: boolean }): Promise<string[]> {
    const table = await this.load();
    return table.readIdsByPrefix(prefix, { ignoreCase: options?.ignoreCase === true });
  }

  /** Ids of agents that are not internal and titled exactly `title`. */
  async listIdsByTitle(title: string): Promise<string[]> {
    const table = await this.load();
    return table.readIdsByTitle(title);
  }

  async findByDaemonExecution(owner: DaemonAgentOwner): Promise<StoredAgentRecord | null> {
    const table = await this.load();
    const record = table.readByDaemonExecution(owner);
    return record && (this.active.get(record.id) ?? record);
  }

  async upsert(record: StoredAgentRecord): Promise<void> {
    await this.load();
    await this.queueRecordMutation(record.id, () => record);
  }

  private queueRecordMutation(
    agentId: string,
    mutate: (existing: StoredAgentRecord | null) => StoredAgentRecord | null,
  ): Promise<void> {
    const previous = this.waitForPendingWrite(agentId);
    const next = previous.then(async () => {
      if (this.deleting.has(agentId)) {
        return undefined;
      }

      const table = await this.load();
      const existing = this.read(table, agentId);
      const record = mutate(existing);
      if (record) this.writeRecord(table, record, existing);
      return undefined;
    });

    const tracked = next.finally(() => {
      if (this.pendingWrites.get(agentId) === tracked) {
        this.pendingWrites.delete(agentId);
      }
    });

    this.pendingWrites.set(agentId, tracked);
    return tracked;
  }

  private writeRecord(
    table: AgentStorageTable,
    record: StoredAgentRecord,
    previous: StoredAgentRecord | null,
  ): void {
    // Cache what a later read of the database returns. The copy also keeps a caller that goes on
    // editing its record from editing the stored one. A record no read could parse, say from a
    // provider's stray value, is kept as written rather than failing the write.
    const copy: StoredAgentRecord = JSON.parse(encodeAgentRecord(record));
    const next = STORED_AGENT_SCHEMA.safeParse(copy).data ?? copy;
    if (!table.writeIfChanged(next)) return;
    this.cacheRecord(next);
    this.emitRecordChange({ previous, next });
  }

  beginDelete(agentId: string): void {
    this.deleting.add(agentId);
  }

  /** Ends a delete that did not happen; the agent's record takes writes again. */
  abandonDelete(agentId: string): void {
    this.deleting.delete(agentId);
  }

  async remove(agentId: string): Promise<void> {
    const table = await this.load();
    this.beginDelete(agentId);
    await this.waitForPendingWrite(agentId);
    const removed = this.read(table, agentId);
    table.delete(agentId);
    this.evictRecord(agentId);
    if (removed) this.emitRecordChange({ previous: removed, next: null });
  }

  async applySnapshot(
    agent: ManagedAgent,
    options?: {
      title?: string | null;
      internal?: boolean;
      previousSessions?: StoredPersistenceHandle[];
    },
  ): Promise<void> {
    await this.load();
    const hasTitleOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "title");
    const hasInternalOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "internal");
    const hasPreviousSessionsOverride =
      options !== undefined && Object.prototype.hasOwnProperty.call(options, "previousSessions");
    await this.queueRecordMutation(agent.id, (existing) =>
      mergeStoredAgentSnapshot(agent, existing, {
        hasTitleOverride,
        hasInternalOverride,
        hasPreviousSessionsOverride,
        options,
      }),
    );
  }

  async setArchivedQueueIds(
    agentId: string,
    ids: readonly string[] | undefined,
    options?: { mode?: "replace" | "merge" | "remove" },
  ): Promise<void> {
    await this.load();
    const mode = options?.mode ?? "replace";
    await this.queueRecordMutation(agentId, (existing) => {
      if (!existing) return null;
      const prev = existing.archivedQueueIds ?? [];
      let next: string[];
      if (mode === "merge") {
        next = Array.from(new Set([...prev, ...(ids ?? [])]));
      } else if (mode === "remove") {
        const toRemove = new Set(ids ?? []);
        next = prev.filter((id) => !toRemove.has(id));
      } else {
        next = Array.from(new Set(ids ?? []));
      }
      if (prev.length === next.length && prev.every((id, index) => id === next[index])) {
        return null;
      }
      if (!next.length) {
        const { archivedQueueIds: _removed, ...rest } = existing;
        return rest;
      }
      return { ...existing, archivedQueueIds: next };
    });
  }

  async clearResumeOnStartup(agentId: string): Promise<void> {
    await this.load();
    await this.queueRecordMutation(agentId, (existing) =>
      existing?.resumeOnStartup ? { ...existing, resumeOnStartup: false } : null,
    );
  }

  async setTitle(agentId: string, title: string): Promise<void> {
    await this.load();
    await this.queueRecordMutation(agentId, (existing) => {
      if (!existing) throw new Error(`Agent ${agentId} not found`);
      return { ...existing, title };
    });
  }

  async flush(): Promise<void> {
    await this.load().catch(() => undefined);
    const writes = Array.from(this.pendingWrites.values());
    await Promise.allSettled(writes);
  }

  private load(): Promise<AgentStorageTable> {
    if (this.table) return Promise.resolve(this.table);
    // A failed load is retried by the next caller.
    this.loadPromise ??= this.doLoad().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async doLoad(): Promise<AgentStorageTable> {
    const table = new AgentStorageTable(this.database, (json, agentId) =>
      this.decodeRecord(json, agentId),
    );
    const imported =
      table.readLegacyImport() ??
      (await importLegacyAgentRecords({
        directory: this.baseDir,
        table,
        parse: parseStoredAgentRecord,
        logger: this.logger,
      }));
    if (imported.legacyDir === "pending") {
      try {
        await moveToBackup(this.baseDir);
        table.markLegacyImport({ ...imported, legacyDir: "retired" });
      } catch (error) {
        // The database is authoritative from the import on; only the cleanup waits.
        this.logger.warn(
          { err: error },
          "Failed to rename the legacy agent directory; retrying on the next start",
        );
      }
    }
    for (const record of table.readActive()) this.cacheRecord(record);
    this.table = table;
    return table;
  }

  private decodeRecord(json: string, agentId: string): StoredAgentRecord | null {
    try {
      return parseStoredAgentRecord(JSON.parse(json));
    } catch (error) {
      this.logger.error({ err: error, agentId }, "Skipping invalid agent record");
      return null;
    }
  }

  private read(table: AgentStorageTable, agentId: string): StoredAgentRecord | null {
    return this.active.get(agentId) ?? table.get(agentId);
  }

  private preferCached(records: StoredAgentRecord[]): StoredAgentRecord[] {
    return records.map((record) => this.active.get(record.id) ?? record);
  }

  private cacheRecord(record: StoredAgentRecord): void {
    this.evictRecord(record.id);
    if (record.archivedAt) return;
    this.active.set(record.id, record);
    if (!record.workspaceId) return;
    const ids = this.activeIdsByWorkspace.get(record.workspaceId) ?? new Set<string>();
    ids.add(record.id);
    this.activeIdsByWorkspace.set(record.workspaceId, ids);
  }

  private evictRecord(agentId: string): void {
    const workspaceId = this.active.get(agentId)?.workspaceId;
    this.active.delete(agentId);
    if (!workspaceId) return;
    const ids = this.activeIdsByWorkspace.get(workspaceId);
    ids?.delete(agentId);
    if (ids?.size === 0) this.activeIdsByWorkspace.delete(workspaceId);
  }

  /**
   * The caught tail of the agent's write queue: resolves once every write
   * queued so far has settled, absorbing any rejection so waiting never
   * fails just because an earlier write did. Callers that must observe their
   * own write's outcome await the promise queueRecordMutation returns.
   */
  private waitForPendingWrite(agentId: string): Promise<void> {
    return (this.pendingWrites.get(agentId) ?? Promise.resolve()).catch(() => undefined);
  }
}
