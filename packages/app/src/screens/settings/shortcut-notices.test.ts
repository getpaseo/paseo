import { describe, expect, it } from "vitest";
import { buildShortcutSections } from "@/core-actions";
import { createRecordingCoreRegistries } from "@/core-actions/testing";
import { actionLabeler, collisionNoticesFor } from "./shortcut-notices";

const MAC = { isMac: true, usesDesktopBindings: true };

function inboxHarness() {
  const core = createRecordingCoreRegistries();
  core.actions.registerAction({ id: "plugin-inbox/answer", title: "Answer decision" });
  core.keybindings.registerBinding({
    id: "plugin-inbox/answer",
    actionId: "plugin-inbox/answer",
    combo: "L",
  });
  core.keybindings.registerBinding({
    id: "plugin-inbox/answer-enter",
    actionId: "plugin-inbox/answer",
    combo: "Enter",
  });
  const sections = buildShortcutSections({
    bindings: core.keybindings.getBindings(),
    platform: MAC,
    translate: (key) => key,
    sections: [
      {
        id: "plugin:inbox",
        title: "Inbox",
        rows: [{ actionId: "plugin-inbox/answer", label: "Answer decision" }],
      },
    ],
  });
  const labelForAction = actionLabeler(sections, core.actions);
  const notices = collisionNoticesFor(
    core.keybindings,
    { mac: MAC.isMac, desktop: MAC.usesDesktopBindings },
    labelForAction,
  );
  return { core, sections, notices };
}

function rowBindingIdsOf(section: { rows: readonly { binding: { id: string } }[] }): string[] {
  return section.rows.map(bindingIdOf);
}

function bindingIdOf(row: { binding: { id: string } }): string {
  return row.binding.id;
}

describe("collision notices in Settings → Shortcuts", () => {
  it("names an action that has no Settings row by its title, never its id", () => {
    const { notices } = inboxHarness();

    const notice = notices.get("plugin-inbox/answer-enter");

    expect(notice).toEqual({
      kind: "collision",
      actionLabels: expect.arrayContaining(["Confirm dictation"]),
    });
    for (const [, each] of notices) {
      if (each.kind !== "collision") continue;
      for (const label of each.actionLabels) expect(label).not.toMatch(/^(paseo|plugin-)[^ ]*\//);
    }
  });

  it("only reports a collision on a binding that has a row to see it on", () => {
    const { sections, notices } = inboxHarness();
    const rowBindingIds = new Set(sections.flatMap(rowBindingIdsOf));

    expect(rowBindingIds.has("plugin-inbox/answer-enter")).toBe(true);
    expect(notices.has("plugin-inbox/answer-enter")).toBe(true);
  });
});
