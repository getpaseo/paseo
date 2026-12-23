import { PROVIDER_ID_PATTERN } from "@getpaseo/protocol/provider-config";
import { describe, expect, it } from "vitest";
import {
  readRemovalCopy,
  createInstanceId,
  newInstanceConfig,
  readBaseProviderId,
} from "./instance";

const taken = (...ids: string[]) => new Set(ids);

describe("createInstanceId", () => {
  it("joins the base provider and the slugified name", () => {
    expect(createInstanceId("claude", "  Work Account! ", taken("claude"))).toBe(
      "claude-work-account",
    );
  });

  it("numbers an id that another provider already holds", () => {
    expect(createInstanceId("codex", "Work", taken("codex-work", "codex-work-2"))).toBe(
      "codex-work-3",
    );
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
  it("keeps its own folder when asked", () => {
    expect(newInstanceConfig({ baseId: "claude", name: " Work ", instanceDir: true })).toEqual({
      extends: "claude",
      label: "Work",
      instanceDir: true,
    });
  });

  it("omits the folder setting when turned off", () => {
    expect(newInstanceConfig({ baseId: "claude", name: "Work", instanceDir: false })).toEqual({
      extends: "claude",
      label: "Work",
    });
  });
});

describe("removal warnings", () => {
  const managed = "settings.providers.instance.removeManaged";
  const kept = "settings.providers.instance.customHint";
  it.each([
    { name: "plain", modes: [], legacy: false, suffix: "WithoutFolder", extra: [] },
    { name: "legacy", modes: [], legacy: true, suffix: "", extra: [] },
    {
      name: "default after possible managed use",
      modes: ["default"],
      legacy: false,
      suffix: "WithoutFolder",
      extra: [managed],
    },
    { name: "managed", modes: ["managed"], legacy: false, suffix: "", extra: [] },
    {
      name: "custom",
      modes: ["custom"],
      legacy: false,
      suffix: "WithoutFolder",
      extra: [managed, kept],
    },
    { name: "mixed", modes: ["custom", "managed"], legacy: false, suffix: "", extra: [kept] },
  ])("$name", ({ modes, legacy, suffix, extra }) => {
    const copy = readRemovalCopy(
      {
        extends: "base",
        instanceSettings: {
          fields: modes.map((key) => ({ type: "directory", label: key, key })),
          values: { managed: { mode: "managed" }, custom: { mode: "custom", path: "/work" } },
          secretStatus: {},
        },
      },
      { instanceDir: legacy },
    );
    expect(copy).toEqual({
      hint: [`settings.providers.instance.removeHint${suffix}`, ...extra],
      message: [`settings.providers.instance.removeMessage${suffix}`, ...extra],
    });
  });
});
