import { describe, expect, it } from "vitest";
import type { CommandCenterContribution } from "./contributions";
import {
  COMMAND_CENTER_FILES_SUBLIST_ID,
  COMMAND_CENTER_MODELS_SUBLIST_ID,
  COMMAND_CENTER_THEMES_SUBLIST_ID,
  resolveCommandCenterSublist,
} from "./sublist";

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
      }),
    ).toBeNull();
  });

  it("resolves a registered item sub-list by id", () => {
    const model = modelSublistContribution();
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_MODELS_SUBLIST_ID, openedDirectly: false },
        contributions: [model],
      }),
    ).toBe(model.sublist);

    const themeSublist: CommandCenterContribution = {
      id: "root:change-theme",
      group: "actions",
      groupRank: 0,
      rank: 6.5,
      keywords: ["theme"],
      visibility: "always",
      presentation: { kind: "action", title: "Change theme", sectionTitle: "Actions" },
      sublist: {
        kind: "items",
        id: COMMAND_CENTER_THEMES_SUBLIST_ID,
        title: "Change theme",
        placeholder: "Search themes...",
        items: [],
      },
    };
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_THEMES_SUBLIST_ID, openedDirectly: false },
        contributions: [themeSublist],
      }),
    ).toBe(themeSublist.sublist);
  });

  it("resolves the registered workspace files sub-list for both action and shortcut entry points", () => {
    const files = filesSublistContribution();
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_FILES_SUBLIST_ID, openedDirectly: true },
        contributions: [files],
      }),
    ).toBe(files.sublist);
  });

  it("prunes any sub-list when its contributor is unavailable", () => {
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_FILES_SUBLIST_ID, openedDirectly: true },
        contributions: [],
      }),
    ).toBeNull();
    expect(
      resolveCommandCenterSublist({
        activeSublist: { id: COMMAND_CENTER_MODELS_SUBLIST_ID, openedDirectly: false },
        contributions: [],
      }),
    ).toBeNull();
  });
});
