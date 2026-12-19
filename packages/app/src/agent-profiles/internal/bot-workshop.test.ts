import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/client";
import {
  appendRule,
  botExportFilename,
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
    expect(() => parseBotFile("not json", [], unusedId)).toThrow("not valid JSON");
    expect(() => parseBotFile(JSON.stringify({ format: "other", bot: BOT }), [], unusedId)).toThrow(
      "not a Paseo Bot export",
    );
    expect(() =>
      parseBotFile(JSON.stringify({ format: "paseo-bot", version: 2, bot: BOT }), [], unusedId),
    ).toThrow("version is not supported");
    expect(() => parseBotFile(JSON.stringify({ id: "x" }), [], unusedId)).toThrow("invalid fields");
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
