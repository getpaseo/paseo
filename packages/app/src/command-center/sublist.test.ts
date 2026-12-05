import { describe, expect, it } from "vitest";
import type { CommandCenterContribution } from "./contributions";
import {
  COMMAND_CENTER_FILES_SUBLIST_ID,
  COMMAND_CENTER_MODELS_SUBLIST_ID,
  resolveCommandCenterSublist,
} from "./sublist";

const FILES_FALLBACK = {
  title: "Search files",
  placeholder: "Search files...",
};

function modelSublistContribution(): CommandCenterContribution {
  return {
    id: "agent:switch-model",
    group: "agent",
    groupRank: -0.5,
    rank: 0,
    keywords: ["switch model"],
    visibility: "always",
    presentation: { kind: "action", title: "Switch model", sectionTitle: "Agent" },
    sublist: {
      kind: "items",
      id: COMMAND_CENTER_MODELS_SUBLIST_ID,
      title: "Switch model",
      placeholder: "Search models...",
      items: [],
    },
  };
}

function filesSublistContribution(): CommandCenterContribution {
  return {
    id: "workspace:search-files",
    group: "workspace",
    groupRank: -1,
    rank: 0.5,
    keywords: ["search", "files"],
    visibility: "always",
    presentation: { kind: "action", title: "Search files", sectionTitle: "Workspace actions" },
    sublist: {
      kind: "workspace-files",
      id: COMMAND_CENTER_FILES_SUBLIST_ID,
      title: "Search files",
      placeholder: "Search files...",
    },
  };
}

describe("resolveCommandCenterSublist", () => {
  it("returns null when no sub-list is active", () => {
    expect(
      resolveCommandCenterSublist({
        activeSublist: null,
        contributions: [modelSublistContribution()],
        hasWorkspace: true,
        filesFallback: FILES_FALLBACK,
      }),
    ).toBeNull();
  });

  it("resolves a registered item sub-list by id", () => {
    const model = modelSublistContribution();
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_MODELS_SUBLIST_ID, openedDirectly: false },
        contributions: [model],
        hasWorkspace: true,
        filesFallback: FILES_FALLBACK,
      }),
    ).toBe(model.sublist);
  });

  it("resolves the workspace files sub-list immediately in a workspace even before registration", () => {
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_FILES_SUBLIST_ID, openedDirectly: true },
        contributions: [],
        hasWorkspace: true,
        filesFallback: FILES_FALLBACK,
      }),
    ).toEqual({
      kind: "workspace-files",
      id: COMMAND_CENTER_FILES_SUBLIST_ID,
      title: "Search files",
      placeholder: "Search files...",
    });
  });

  it("prunes workspace files sub-list outside a workspace even if registered", () => {
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_FILES_SUBLIST_ID, openedDirectly: true },
        contributions: [filesSublistContribution()],
        hasWorkspace: false,
        filesFallback: FILES_FALLBACK,
      }),
    ).toBeNull();
  });

  it("prunes an item sub-list when its contributor unmounts", () => {
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_MODELS_SUBLIST_ID, openedDirectly: false },
        contributions: [],
        hasWorkspace: true,
        filesFallback: FILES_FALLBACK,
      }),
    ).toBeNull();
  });
});
