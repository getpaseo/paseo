import { describe, expect, test, vi } from "vitest";

import { setAgentProviderToolCatalogFactory } from "./provider-tool-catalog.js";
import type { PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import type { PaseoToolCatalog } from "./tools/types.js";

describe("agent provider tool catalog wiring", () => {
  test("forwards the caller ID and Paseo tool policy into the caller manifest", () => {
    const policy = { disabledTools: ["disabled_plugin"] };
    const hostDependencies = {} as PaseoToolHostDependencies;
    const pluginManifest = { tools: new Map() } satisfies Pick<PaseoToolCatalog, "tools">;
    const createHostDependencies = vi.fn(() => hostDependencies);
    const createManifest = vi.fn(() => pluginManifest);
    const getPaseoToolPolicy = vi.fn((callerAgentId: string) =>
      callerAgentId === "agent-plugin" ? policy : undefined,
    );
    const setPaseoToolCatalogFactory = vi.fn();

    setAgentProviderToolCatalogFactory({
      agentProviderRuntime: { setPaseoToolCatalogFactory },
      enabled: true,
      wiring: { createHostDependencies, createManifest, getPaseoToolPolicy },
    });

    expect(setPaseoToolCatalogFactory).toHaveBeenCalledOnce();
    const factory = setPaseoToolCatalogFactory.mock.calls[0]?.[0];
    expect(factory).toBeTypeOf("function");
    if (typeof factory !== "function") throw new Error("Expected an enabled catalog factory");

    expect(factory("agent-plugin")).toBe(pluginManifest);
    expect(getPaseoToolPolicy).toHaveBeenCalledWith("agent-plugin");
    expect(createHostDependencies).toHaveBeenCalledWith({
      callerAgentId: "agent-plugin",
      paseoToolPolicy: policy,
    });
    expect(createManifest).toHaveBeenCalledWith(hostDependencies);

    expect(factory()).toBe(pluginManifest);
    expect(createHostDependencies).toHaveBeenLastCalledWith({});
    expect(getPaseoToolPolicy).toHaveBeenCalledOnce();
  });

  test("clears the manifest factory when Paseo tools are disabled", () => {
    const setPaseoToolCatalogFactory = vi.fn();
    const wiring = {
      createHostDependencies: vi.fn(),
      createManifest: vi.fn(),
      getPaseoToolPolicy: vi.fn(),
    };

    setAgentProviderToolCatalogFactory({
      agentProviderRuntime: { setPaseoToolCatalogFactory },
      enabled: true,
      wiring,
    });
    const enabledFactory = setPaseoToolCatalogFactory.mock.calls[0]?.[0];
    expect(enabledFactory).toBeTypeOf("function");

    setAgentProviderToolCatalogFactory({
      agentProviderRuntime: { setPaseoToolCatalogFactory },
      enabled: false,
      wiring,
    });

    expect(setPaseoToolCatalogFactory.mock.calls.map(([factory]) => factory)).toEqual([
      enabledFactory,
      null,
    ]);
    expect(wiring.createHostDependencies).not.toHaveBeenCalled();
    expect(wiring.createManifest).not.toHaveBeenCalled();
    expect(wiring.getPaseoToolPolicy).not.toHaveBeenCalled();
  });
});
