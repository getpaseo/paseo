import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderModel } from "@getpaseo/plugin/server/provider";

function describeModel(model: ProviderModel): ProviderModel {
  if (model.description) return model;

  // A DSH model ID is an opaque route that session/set_config_option takes verbatim.
  try {
    const route: unknown = JSON.parse(model.id);
    if (
      Array.isArray(route) &&
      route.length === 2 &&
      typeof route[0] === "string" &&
      typeof route[1] === "string"
    ) {
      return { ...model, description: route[0] };
    }
  } catch {
    // Leave non-route IDs as sent by the agent.
  }
  return model;
}

export const dshModels: AcpTransformer = {
  discover(catalog) {
    return { ...catalog, models: catalog.models.map(describeModel) };
  },
  config(state) {
    return { ...state, models: state.models.map(describeModel) };
  },
};
