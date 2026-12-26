import { PROVIDER_ID_PATTERN } from "@getpaseo/protocol/provider-config";
import { describe, expect, it } from "vitest";
import {
  createInstanceId,
  newInstanceConfig,
  readBaseProviderId,
  readRemovalMessage,
} from "./instance";

const taken = (...ids: string[]) => new Set(ids);

describe("createInstanceId", () => {
  it.each([
    ["claude", "Claude (Work)", "claude-work"],
    ["codex", "Codex (Work)", "codex-work"],
    ["claude", "Claude", "claude-2"],
    ["claude", "Claudette", "claude-claudette"],
    ["acme.agent", "Acme Agent (Work)", "acme-agent-work"],
  ])("uses the base slug once for %s named %s", (base, name, expected) => {
    expect(createInstanceId(base, name, taken(base))).toBe(expected);
  });

  it("joins the base provider and the slugified name", () => {
    expect(createInstanceId("claude", "  Work Account! ", taken("claude"))).toBe(
      "claude-work-account",
    );
  });

  it("numbers an id that another provider already holds", () => {
    expect(createInstanceId("codex", "Codex (Work)", taken("codex-work", "codex-work-2"))).toBe(
      "codex-work-3",
    );
  });

  it("never takes a built-in provider's ID, listed or not", () => {
    expect(createInstanceId("claude", "Claude", taken())).toBe("claude-2");
  });

  it("numbers the base when the name has no letters or digits it can keep", () => {
    expect(createInstanceId("claude", "仕事", taken("claude"))).toBe("claude-2");
  });

  it.each(["acme.agent", "my_provider", "9router"])("makes a valid id from base %s", (base) => {
    expect(createInstanceId(base, "Work", taken(base))).toMatch(PROVIDER_ID_PATTERN);
  });
});

describe("readBaseProviderId", () => {
  it("is the provider itself for a registered provider", () => {
    expect(readBaseProviderId({ provider: "claude" }, {})).toBe("claude");
  });

  it("is the base for an instance", () => {
    expect(readBaseProviderId({ provider: "claude-work", extends: "claude" }, {})).toBe("claude");
  });

  it("is nothing for a custom agent command, which has no base to copy", () => {
    expect(readBaseProviderId({ provider: "junie" }, { junie: { extends: "acp" } })).toBeNull();
  });
});

describe("newInstanceConfig", () => {
  it("starts with the base and trimmed name", () => {
    expect(newInstanceConfig({ baseId: "claude", name: " Work " })).toEqual({
      extends: "claude",
      label: "Work",
    });
  });
});

it("explains managed folder ownership regardless of the current selection", () => {
  const entry = { extends: "base", instanceSettings: { fields: [{ type: "directory" }] } };
  const copy = "settings.providers.instance.removeDirectory";
  expect(readRemovalMessage(entry)).toBe(copy);
});
