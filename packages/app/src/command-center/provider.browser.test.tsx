import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandCenterContribution, CommandCenterContributionSnapshot } from "./contributions";
import {
  CommandCenterProvider,
  useCommandCenterActions,
  useCommandCenterContributions,
} from "./provider";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOOP = () => undefined;

function makeAction(id: string, title = id): CommandCenterContribution {
  return {
    id,
    group: "actions",
    groupRank: 0,
    rank: 0,
    keywords: [],
    visibility: "always",
    run: NOOP,
    presentation: { kind: "action", title },
  };
}

const snapshots: CommandCenterContributionSnapshot[] = [];
function recordSnapshot(snapshot: CommandCenterContributionSnapshot) {
  snapshots.push(snapshot);
}

function Observer() {
  const snapshot = useCommandCenterContributions();
  recordSnapshot(snapshot);
  return null;
}

function Registrar({
  sourceId = "workspace",
  enabled,
  actions,
}: {
  sourceId?: string;
  enabled: boolean;
  actions: readonly CommandCenterContribution[];
}) {
  useCommandCenterActions({ sourceId, enabled, actions });
  return null;
}

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  snapshots.length = 0;
  await act(async () => root.render(null));
});

describe("useCommandCenterActions", () => {
  it("replaces in place without remove churn when actions update or remain equivalent", async () => {
    const render = async (
      props: {
        sourceId?: string;
        enabled: boolean;
        actions: readonly CommandCenterContribution[];
      } | null,
    ) => {
      await act(async () => {
        root.render(
          <CommandCenterProvider>
            <Observer />
            {props ? <Registrar {...props} /> : null}
          </CommandCenterProvider>,
        );
      });
    };

    const firstAction = makeAction("first");
    await render({ enabled: true, actions: [firstAction] });
    const initialSnapshot = snapshots.at(-1)!;
    expect(initialSnapshot.contributions.map((item) => item.id)).toEqual(["workspace:first"]);

    // Updating to a fresh array containing the exact same action must NOT remove and re-add the
    // owner, so the snapshot reference stays identical.
    await render({ enabled: true, actions: [firstAction] });
    expect(snapshots.at(-1)).toBe(initialSnapshot);

    // Updating to an equivalent fresh action object also keeps the snapshot reference identical.
    await render({ enabled: true, actions: [makeAction("first")] });
    expect(snapshots.at(-1)).toBe(initialSnapshot);

    // Updating to a different action replaces in place.
    await render({ enabled: true, actions: [makeAction("second")] });
    expect(snapshots.at(-1)?.contributions.map((item) => item.id)).toEqual(["workspace:second"]);

    // Disabling removes the owner.
    await render({ enabled: false, actions: [makeAction("second")] });
    expect(snapshots.at(-1)?.contributions).toEqual([]);

    // Re-enabling registers again.
    await render({ enabled: true, actions: [makeAction("third")] });
    expect(snapshots.at(-1)?.contributions.map((item) => item.id)).toEqual(["workspace:third"]);

    // Changing sourceId removes the old owner and registers the new one.
    await render({ sourceId: "other", enabled: true, actions: [makeAction("third")] });
    expect(snapshots.at(-1)?.contributions.map((item) => item.id)).toEqual(["other:third"]);

    // Unmounting removes the owner.
    await render(null);
    expect(snapshots.at(-1)?.contributions).toEqual([]);
  });
});
