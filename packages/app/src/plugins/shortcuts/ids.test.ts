import { describe, expect, it } from "vitest";
import { pluginIdOfAction, pluginRegistryId, pluginScopeName } from "./ids";

describe("plugin shortcut ids", () => {
  it("puts a plugin's ids and scope names under its plugin id", () => {
    expect(pluginRegistryId("linear", "issue.next")).toBe("linear.issue.next");
    expect(pluginScopeName("linear", "list")).toBe("linear.list");
  });

  it("reads the authoring plugin from the first segment of an action id", () => {
    expect(pluginIdOfAction("linear.issue.next")).toBe("linear");
    expect(pluginIdOfAction("plugin-tools.open")).toBe("plugin-tools");
  });

  it("names no plugin for a core action id", () => {
    expect(pluginIdOfAction("paseo.workspace.archive")).toBeNull();
  });

  it.each(["", "linear", ".open", "Linear.open", "linear/issue.next"])(
    "names no plugin for %j",
    (actionId) => {
      expect(pluginIdOfAction(actionId)).toBeNull();
    },
  );
});
