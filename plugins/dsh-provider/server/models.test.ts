import type { AcpDiscoveryContext } from "@getpaseo/plugin/server/acp";
import type { ProviderCatalog, ProviderConfigState } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { dshModels } from "./models.js";

const route = '[ "custom/source", "shared/model" ]';
const catalog: ProviderCatalog = {
  defaultModel: route,
  models: [
    { id: route, label: "Shared", description: "" },
    { id: '["another","shared/model"]', label: "Shared", description: "Existing description" },
    { id: '["third","shared/model"]', label: "Shared" },
    { id: '["wrong",null]', label: "Invalid route" },
    { id: '["wrong","shape","extra"]', label: "Invalid route" },
    { id: "opaque-id", label: "Opaque" },
  ],
  modes: [],
};
const context: AcpDiscoveryContext = {
  sessionId: "session",
  config: {
    async read() {
      throw new Error("Unexpected configuration read");
    },
    async set() {
      throw new Error("Unexpected configuration write");
    },
  },
  async request() {
    throw new Error("Unexpected ACP request");
  },
};
const descriptions = [
  "custom/source",
  "Existing description",
  "third",
  undefined,
  undefined,
  undefined,
];

describe("DeepSeek Harness model routes", () => {
  it("adds provider descriptions in discovery and keeps every route ID intact", async () => {
    const found = await dshModels.discover!(catalog, context);
    expect(found.defaultModel).toBe(route);
    expect(found.models.map((model) => model.id)).toEqual(catalog.models.map((model) => model.id));
    expect(found.models.map((model) => model.description)).toEqual(descriptions);
  });

  it("shows the same descriptions in the running session's model list", () => {
    const state: ProviderConfigState = {
      models: catalog.models,
      modes: [],
      model: route,
      thinkingOptions: [],
    };
    const transformed = dshModels.config!(state, context);
    expect(transformed.model).toBe(route);
    expect(transformed.models.map((model) => model.id)).toEqual(
      catalog.models.map((model) => model.id),
    );
    expect(transformed.models.map((model) => model.description)).toEqual(descriptions);
  });
});
