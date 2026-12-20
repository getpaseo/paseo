import type { AgentProfile } from "@getpaseo/client";
import { AgentProfileSchema } from "@getpaseo/protocol/agent-profile";

export const BOT_FILE_EXTENSION = ".paseo-bot.json";
export const BOT_FILE_FORMAT = "paseo-bot";
export const BOT_FILE_VERSION = 1;

export const DIFF_FIELDS = [
  "name",
  "provider",
  "model",
  "modeId",
  "thinkingOptionId",
  "systemPrompt",
  "skills",
  "skillInstructions",
  "toolGroups",
  "placeholder",
  "notes",
  "localSkillPaths",
  "mcpServers",
  "allowedWorkerBots",
  "defaultPanel",
  "launchFields",
  "quickPrompts",
  "projectMemoryEnabled",
] as const;

export type BotDiffField = (typeof DIFF_FIELDS)[number];
export type BotDiffFieldKey = BotDiffField | "unknown";

export function botDiffFieldKey(field: string): BotDiffFieldKey {
  return (DIFF_FIELDS as readonly string[]).includes(field) ? (field as BotDiffField) : "unknown";
}

const REVISION_SOURCES = [
  "manual",
  "builder",
  "sop",
  "sop_proposal",
  "rollback",
  "initial",
  "import",
] as const;

export type BotRevisionSourceKey = (typeof REVISION_SOURCES)[number] | "unknown";

export function botRevisionSourceKey(source: string): BotRevisionSourceKey {
  return (REVISION_SOURCES as readonly string[]).includes(source)
    ? (source as Exclude<BotRevisionSourceKey, "unknown">)
    : "unknown";
}

export const BOT_FILE_PARSE_ERROR_MESSAGES = {
  invalidJson: "The file is not valid JSON",
  invalidShape: "The Bot file must contain an object",
  invalidFormat: "The file is not a Paseo Bot export",
  unsupportedVersion: "The Bot file version is not supported",
  invalidFields: "The Bot file has invalid fields",
  missingIdentity: "The Bot needs an id, name, and provider",
} as const;

export type BotFileParseErrorCode = keyof typeof BOT_FILE_PARSE_ERROR_MESSAGES;

export class BotFileParseError extends Error {
  readonly code: BotFileParseErrorCode;

  constructor(code: BotFileParseErrorCode) {
    super(BOT_FILE_PARSE_ERROR_MESSAGES[code]);
    this.name = "BotFileParseError";
    this.code = code;
  }
}

export function botFileParseErrorCode(error: unknown): BotFileParseErrorCode | null {
  return error instanceof BotFileParseError ? error.code : null;
}

export type BotImportErrorCode = BotFileParseErrorCode | "invalidFile" | "import";

export function botImportErrorKey(code: BotImportErrorCode): string {
  if (code === "invalidFile") return "botEnhancements.workshop.invalidFile";
  if (code === "import") return "botEnhancements.workshop.importError";
  return `botEnhancements.workshop.parseErrors.${code}`;
}

export interface BotFieldDiff {
  field: BotDiffField;
  before: unknown;
  after: unknown;
}

function comparable(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function diffBotProfiles(current: AgentProfile, candidate: AgentProfile): BotFieldDiff[] {
  return DIFF_FIELDS.flatMap((field) => {
    const before = current[field];
    const after = candidate[field];
    return comparable(before) === comparable(after) ? [] : [{ field, before, after }];
  });
}

export function serializeBotFile(bot: AgentProfile): string {
  return `${JSON.stringify(
    { format: BOT_FILE_FORMAT, version: BOT_FILE_VERSION, bot },
    null,
    2,
  )}\n`;
}

export function botExportFilename(bot: AgentProfile): string {
  const slug = bot.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${slug || "bot"}${BOT_FILE_EXTENSION}`;
}

export function parseBotFile(
  text: string,
  existingBots: readonly AgentProfile[],
  createId: () => string,
): { bot: AgentProfile; idChanged: boolean } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BotFileParseError("invalidJson");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BotFileParseError("invalidShape");
  }
  const envelope = value as Record<string, unknown>;
  const rawBot = envelope.format === BOT_FILE_FORMAT ? envelope.bot : envelope;
  if (envelope.format !== undefined && envelope.format !== BOT_FILE_FORMAT) {
    throw new BotFileParseError("invalidFormat");
  }
  if (envelope.version !== undefined && envelope.version !== BOT_FILE_VERSION) {
    throw new BotFileParseError("unsupportedVersion");
  }
  const parsed = AgentProfileSchema.safeParse(rawBot);
  if (!parsed.success) {
    throw new BotFileParseError("invalidFields");
  }
  const bot = parsed.data;
  if (!bot.id.trim() || !bot.name.trim() || !bot.provider.trim()) {
    throw new BotFileParseError("missingIdentity");
  }
  const idChanged = existingBots.some((existing) => existing.id === bot.id);
  return {
    bot: idChanged ? { ...bot, id: createId(), locked: false, isBuiltin: false } : bot,
    idChanged,
  };
}

export type SopField = "skillInstructions" | "placeholder" | "notes";
export interface SopProposal {
  botId: string;
  botName?: string;
  summary: string;
  current: Partial<Record<SopField, string>>;
  proposed: Partial<Record<SopField, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSopFields(value: unknown): Partial<Record<SopField, string>> | null {
  if (!isRecord(value)) return null;
  const fields: Partial<Record<SopField, string>> = {};
  for (const field of ["skillInstructions", "placeholder", "notes"] as const) {
    const fieldValue = value[field];
    if (fieldValue !== undefined && typeof fieldValue !== "string") return null;
    if (typeof fieldValue === "string") fields[field] = fieldValue;
  }
  return fields;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export function isSopProposalTool(toolName: string): boolean {
  const trimmed = toolName.trim();
  return (
    trimmed === "propose_bot_sop_update" ||
    trimmed.endsWith("__propose_bot_sop_update") ||
    trimmed.endsWith(".propose_bot_sop_update")
  );
}

export function parseSopProposal(
  toolName: string,
  input: unknown,
  output: unknown,
): SopProposal | null {
  if (!isSopProposalTool(toolName)) return null;
  const candidates = [input, output].flatMap((value) => {
    const parsed = parseJson(value);
    if (!isRecord(parsed)) return [];
    const nested = [parsed.structuredContent, parsed.result, parsed.output, parsed];
    return nested.flatMap((candidate) => {
      const unwrapped = parseJson(candidate);
      return isRecord(unwrapped) && typeof unwrapped.content === "string"
        ? [unwrapped, parseJson(unwrapped.content)]
        : [unwrapped];
    });
  });
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const current = readSopFields(candidate.current);
    const proposed = readSopFields(candidate.proposed);
    if (
      typeof candidate.botId !== "string" ||
      typeof candidate.summary !== "string" ||
      candidate.requiresUserApproval !== true ||
      !current ||
      !proposed
    ) {
      continue;
    }
    return {
      botId: candidate.botId,
      ...(typeof candidate.botName === "string" ? { botName: candidate.botName } : {}),
      summary: candidate.summary,
      current,
      proposed,
    };
  }
  return null;
}

export function sopApplyInput(proposal: SopProposal) {
  return {
    botId: proposal.botId,
    ...proposal.proposed,
    summary: proposal.summary,
  };
}

export function appendRule(existing: string, rule: string): string {
  const trimmedRule = rule.trim();
  if (!trimmedRule) return existing;
  const trimmedExisting = existing.trimEnd();
  return trimmedExisting ? `${trimmedExisting}\n\n${trimmedRule}` : trimmedRule;
}
