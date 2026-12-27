import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { findModelByReference, formatShortModelLabel } from "./model-catalog";

describe("findModelByReference", () => {
  it("prefers an exact model id over another model's alias", () => {
    const models: AgentModelDefinition[] = [
      {
        provider: "claude",
        id: "canonical-model",
        label: "Canonical model",
        aliases: ["gateway-model"],
      },
      {
        provider: "claude",
        id: "gateway-model",
        label: "Exact gateway model",
      },
    ];

    expect(findModelByReference(models, "gateway-model")?.label).toBe("Exact gateway model");
  });
});

describe("formatShortModelLabel", () => {
  it("keeps plain model names intact with no prefix", () => {
    expect(formatShortModelLabel("Claude Opus 4.6")).toEqual({
      prefix: null,
      name: "Claude Opus 4.6",
    });
  });

  it("splits slash-qualified router model ids into prefix and short name", () => {
    expect(formatShortModelLabel("openrouter/moonshotai/kimi-k3.1-pro")).toEqual({
      prefix: "openrouter/moonshotai/",
      name: "kimi-k3.1-pro",
    });
  });

  it("ignores leading or trailing slashes", () => {
    expect(formatShortModelLabel("/leading")).toEqual({ prefix: null, name: "/leading" });
    expect(formatShortModelLabel("trailing/")).toEqual({ prefix: null, name: "trailing/" });
  });
});
