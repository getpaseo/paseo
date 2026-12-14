import { describe, expect, test } from "vitest";
import {
  getPanelInstanceAttributes,
  setPanelInstanceAttributes,
  subscribePanelInstanceAttributes,
} from "./panel-instance-attributes";

describe("panel instance attributes", () => {
  test("keeps runtime attributes isolated by workspace and tab", () => {
    const first = { serverId: "server", workspaceId: "one", tabId: "tab" };
    const second = { serverId: "server", workspaceId: "two", tabId: "tab" };

    setPanelInstanceAttributes(first, { modified: true });

    expect(getPanelInstanceAttributes(first)).toEqual({ modified: true });
    expect(getPanelInstanceAttributes(second)).toEqual({ modified: false });

    setPanelInstanceAttributes(first, { modified: false });
  });

  test("notifies subscribers only when attributes change", () => {
    const identity = { serverId: "server", workspaceId: "workspace", tabId: "observed" };
    let notifications = 0;
    const unsubscribe = subscribePanelInstanceAttributes(identity, () => {
      notifications += 1;
    });

    setPanelInstanceAttributes(identity, { modified: true });
    setPanelInstanceAttributes(identity, { modified: true });
    setPanelInstanceAttributes(identity, { modified: false });

    expect(notifications).toBe(2);
    unsubscribe();
  });

  test("stores trimmed title overrides independently of modified and clears on empty or whitespace", () => {
    const first = { serverId: "server", workspaceId: "one", tabId: "tab-title" };
    const second = { serverId: "server", workspaceId: "two", tabId: "tab-title" };

    setPanelInstanceAttributes(first, { modified: false, title: "  Review (3)  " });

    expect(getPanelInstanceAttributes(first)).toEqual({
      modified: false,
      title: "Review (3)",
    });
    expect(getPanelInstanceAttributes(second)).toEqual({ modified: false });

    setPanelInstanceAttributes(first, { modified: true, title: "Review (3)" });
    expect(getPanelInstanceAttributes(first)).toEqual({
      modified: true,
      title: "Review (3)",
    });

    setPanelInstanceAttributes(first, { modified: true, title: "   " });
    expect(getPanelInstanceAttributes(first)).toEqual({ modified: true });

    setPanelInstanceAttributes(first, { modified: false, title: "" });
    expect(getPanelInstanceAttributes(first)).toEqual({ modified: false });
  });

  test("notifies subscribers only when normalized title changes", () => {
    const identity = { serverId: "server", workspaceId: "workspace", tabId: "title-observed" };
    let notifications = 0;
    const unsubscribe = subscribePanelInstanceAttributes(identity, () => {
      notifications += 1;
    });

    setPanelInstanceAttributes(identity, { modified: false, title: "   " });
    setPanelInstanceAttributes(identity, { modified: false, title: "  Custom  " });
    setPanelInstanceAttributes(identity, { modified: false, title: "Custom" });
    setPanelInstanceAttributes(identity, { modified: false, title: "" });

    expect(notifications).toBe(2);
    unsubscribe();
  });
});
