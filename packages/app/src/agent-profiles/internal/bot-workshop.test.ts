import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/client";
import {
  appendRule,
  BotFileParseError,
  botDiffFieldKey,
  botFileParseErrorCode,
  botImportErrorKey,
  botRevisionSourceKey,
  botExportFilename,
  DIFF_FIELDS,
  diffBotProfiles,
  parseBotFile,
  parseSopProposal,
  serializeBotFile,
  sopApplyInput,
} from "./bot-workshop";

const BOT: AgentProfile = {
  id: "release",
  name: "Release Bot",
  provider: "claude",
  model: "opus",
  skillInstructions: "Old SOP",
  localSkillPaths: ["/skills/release"],
  defaultPanel: "diff",
};

const unusedId = () => "unused";

describe("Bot workshop helpers", () => {
  it("reports only changed fields between a revision and current config", () => {
    expect(
      diffBotProfiles(BOT, {
        ...BOT,
        name: "Release Bot",
        model: "sonnet",
        skillInstructions: "New SOP",
        defaultPanel: "diff",
      }),
    ).toEqual([
      { field: "model", before: "opus", after: "sonnet" },
      { field: "skillInstructions", before: "Old SOP", after: "New SOP" },
    ]);
    expect(diffBotProfiles(BOT, { ...BOT })).toEqual([]);
  });

  it("round-trips an export and allocates a fresh id on conflict", () => {
    const text = serializeBotFile(BOT);
    expect(botExportFilename(BOT)).toBe("release-bot.paseo-bot.json");
    expect(parseBotFile(text, [], () => "unused")).toEqual({ bot: BOT, idChanged: false });
    expect(parseBotFile(text, [BOT], () => "release-copy")).toEqual({
      bot: { ...BOT, id: "release-copy", locked: false, isBuiltin: false },
      idChanged: true,
    });
  });

  it("rejects malformed and unsupported Bot files", () => {
    const cases = [
      ["not json", "invalidJson", "The file is not valid JSON"],
      ["[]", "invalidShape", "The Bot file must contain an object"],
      [
        JSON.stringify({ format: "other", bot: BOT }),
        "invalidFormat",
        "The file is not a Paseo Bot export",
      ],
      [
        JSON.stringify({ format: "paseo-bot", version: 2, bot: BOT }),
        "unsupportedVersion",
        "The Bot file version is not supported",
      ],
      [JSON.stringify({ id: "x" }), "invalidFields", "The Bot file has invalid fields"],
      [
        JSON.stringify({ id: "", name: "", provider: "" }),
        "missingIdentity",
        "The Bot needs an id, name, and provider",
      ],
    ] as const;
    for (const [text, code, message] of cases) {
      try {
        parseBotFile(text, [], unusedId);
        throw new Error("Expected parsing to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(BotFileParseError);
        expect(error).toMatchObject({ code, message });
        expect(botFileParseErrorCode(error)).toBe(code);
      }
    }
    expect(botFileParseErrorCode(new Error("server error"))).toBeNull();
    expect(botImportErrorKey("invalidJson")).toBe(
      "botEnhancements.workshop.parseErrors.invalidJson",
    );
    expect(botImportErrorKey("invalidFile")).toBe("botEnhancements.workshop.invalidFile");
    expect(botImportErrorKey("import")).toBe("botEnhancements.workshop.importError");
  });

  it("maps revision sources and diff fields to complete translation keys", () => {
    expect(
      ["manual", "builder", "sop", "sop_proposal", "rollback", "initial", "import"].map(
        botRevisionSourceKey,
      ),
    ).toEqual(["manual", "builder", "sop", "sop_proposal", "rollback", "initial", "import"]);
    expect(botRevisionSourceKey("future_source")).toBe("unknown");
    expect(DIFF_FIELDS.map(botDiffFieldKey)).toEqual(DIFF_FIELDS);
    expect(botDiffFieldKey("futureField")).toBe("unknown");
  });

  it("reads the coordinated SOP result contract and builds an apply input", () => {
    const payload = {
      botId: "release",
      botName: "Release Bot",
      summary: "Tighten release checks",
      requiresUserApproval: true,
      current: { skillInstructions: "Old SOP", notes: "Old notes" },
      proposed: { skillInstructions: "New SOP", placeholder: "Release something" },
    };
    const proposal = parseSopProposal(
      "paseo__propose_bot_sop_update",
      {},
      {
        structuredContent: payload,
      },
    );
    expect(proposal).toEqual({
      botId: "release",
      botName: "Release Bot",
      summary: "Tighten release checks",
      current: { skillInstructions: "Old SOP", notes: "Old notes" },
      proposed: { skillInstructions: "New SOP", placeholder: "Release something" },
    });
    expect(proposal && sopApplyInput(proposal)).toEqual({
      botId: "release",
      skillInstructions: "New SOP",
      placeholder: "Release something",
      summary: "Tighten release checks",
    });
    expect(parseSopProposal("propose_bot_sop_update", payload, undefined)).toEqual(proposal);
    expect(
      parseSopProposal("paseo.propose_bot_sop_update", {}, { output: JSON.stringify(payload) }),
    ).toEqual(proposal);
    expect(parseSopProposal("other_tool", payload, undefined)).toBeNull();
    expect(
      parseSopProposal("propose_bot_sop_update", { ...payload, requiresUserApproval: false }, null),
    ).toBeNull();
  });

  it("appends nonblank rules without adding leading separators", () => {
    expect(appendRule("", "  Run tests  ")).toBe("Run tests");
    expect(appendRule("Existing\n", "Run tests")).toBe("Existing\n\nRun tests");
    expect(appendRule("Existing", "  ")).toBe("Existing");
  });
});
