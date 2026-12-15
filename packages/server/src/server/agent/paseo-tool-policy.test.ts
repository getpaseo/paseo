import { describe, expect, test } from "vitest";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

import {
  isPaseoToolEnabled,
  mergePaseoToolPolicies,
  resolvePaseoToolPolicy,
} from "./paseo-tool-policy.js";

describe("Paseo tool policy", () => {
  test("defaults to all Paseo tools and resolves only the exact provider ID", () => {
    const customPolicy = {
      enabled: true,
      disabledTools: ["list_agents"],
    } satisfies ProviderPaseoToolsPolicy;

    expect(
      resolvePaseoToolPolicy("custom-claude", {
        claude: { paseoTools: { enabled: false } },
        "custom-claude": { paseoTools: customPolicy },
      }),
    ).toBe(customPolicy);
    expect(resolvePaseoToolPolicy("other-custom", { claude: { paseoTools: customPolicy } })).toBe(
      undefined,
    );
    expect(isPaseoToolEnabled(undefined, "list_agents")).toBe(true);
  });

  test("applies the provider gate and sparse disabled tools without filtering speak", () => {
    expect(isPaseoToolEnabled({ enabled: false }, "list_agents")).toBe(false);
    expect(isPaseoToolEnabled({ enabled: false }, "speak")).toBe(true);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "list_agents"),
    ).toBe(false);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "create_agent"),
    ).toBe(true);
  });

  test("limits tools to the allowed set while keeping disabled and speak precedence", () => {
    const policy = {
      enabled: true,
      allowedTools: ["list_agents", "create_agent", "speak"],
      disabledTools: ["create_agent"],
    } satisfies ProviderPaseoToolsPolicy;

    expect(isPaseoToolEnabled(policy, "list_agents")).toBe(true);
    expect(isPaseoToolEnabled(policy, "create_agent")).toBe(false);
    expect(isPaseoToolEnabled(policy, "speak")).toBe(true);
    expect(isPaseoToolEnabled(policy, "create_workspace")).toBe(false);
    expect(isPaseoToolEnabled({ allowedTools: [] }, "list_agents")).toBe(false);
    expect(
      isPaseoToolEnabled({ enabled: false, allowedTools: ["list_agents"] }, "list_agents"),
    ).toBe(false);
    expect(isPaseoToolEnabled({ enabled: false, allowedTools: [] }, "speak")).toBe(true);
  });

  test("merges provider and agent policies with conservative precedence", () => {
    expect(mergePaseoToolPolicies(undefined, undefined)).toBeUndefined();
    expect(mergePaseoToolPolicies(undefined, { disabledTools: ["list_agents"] })).toEqual({
      enabled: true,
      disabledTools: ["list_agents"],
    });
    expect(
      mergePaseoToolPolicies(
        {
          enabled: true,
          disabledTools: ["list_agents"],
          allowedTools: ["list_agents", "create_agent"],
        },
        { enabled: true, disabledTools: ["create_agent"], allowedTools: ["create_agent", "speak"] },
      ),
    ).toEqual({
      enabled: true,
      disabledTools: ["list_agents", "create_agent"],
      allowedTools: ["create_agent"],
    });
    expect(
      mergePaseoToolPolicies(
        { enabled: false, allowedTools: ["list_agents", "create_agent"] },
        undefined,
      ),
    ).toEqual({ enabled: false, allowedTools: ["list_agents", "create_agent"] });
    expect(mergePaseoToolPolicies({ enabled: true }, { enabled: false })).toEqual({
      enabled: false,
    });
  });

  test("keeps whichever side specifies allowedTools and intersects when both do", () => {
    expect(
      mergePaseoToolPolicies({ allowedTools: ["list_agents", "create_agent"] }, {}),
    ).toMatchObject({ allowedTools: ["list_agents", "create_agent"] });
    expect(mergePaseoToolPolicies({}, { allowedTools: ["create_schedule"] })).toMatchObject({
      allowedTools: ["create_schedule"],
    });
    expect(
      mergePaseoToolPolicies(
        { allowedTools: ["list_agents", "create_agent"] },
        { allowedTools: ["create_agent"] },
      ),
    ).toMatchObject({ allowedTools: ["create_agent"] });
  });
});
