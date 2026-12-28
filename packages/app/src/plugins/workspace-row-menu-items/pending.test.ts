import { describe, expect, it } from "vitest";
import type { InstalledPlugin } from "../types";
import { isRowButtonPending, runRowButtonAction } from "./pending";

function rowItem(): InstalledPlugin["workspaceRowMenuItems"][number] {
  return { id: "sync", title: "Sync", button: { icon: "RefreshCw" }, Component: () => null };
}

function slowAction() {
  let runs = 0;
  let settle = { resolve: () => {}, reject: (_error: Error) => {} };
  return {
    run: () => {
      runs += 1;
      return new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    runs: () => runs,
    settle: () => settle,
  };
}

describe("runRowButtonAction", () => {
  it("ignores a second press until the first settles", async () => {
    const item = rowItem();
    const action = slowAction();
    const first = runRowButtonAction(item, "a", action.run);
    await runRowButtonAction(item, "a", action.run);
    expect(action.runs()).toBe(1);
    expect(isRowButtonPending(item, "a")).toBe(true);

    action.settle().resolve();
    await first;
    expect(isRowButtonPending(item, "a")).toBe(false);
    void runRowButtonAction(item, "a", action.run);
    expect(action.runs()).toBe(2);
  });

  it("keeps workspaces and items apart", () => {
    const item = rowItem();
    const action = slowAction();
    void runRowButtonAction(item, "a", action.run);
    void runRowButtonAction(item, "b", action.run);
    void runRowButtonAction(rowItem(), "a", action.run);
    expect(action.runs()).toBe(3);
  });

  it("accepts presses again after a failure", async () => {
    const item = rowItem();
    const action = slowAction();
    const first = runRowButtonAction(item, "a", action.run);
    action.settle().reject(new Error("offline"));
    await expect(first).rejects.toThrow("offline");
    expect(isRowButtonPending(item, "a")).toBe(false);
  });
});
