import { it, expect } from "vitest";
import type {
  DirectoryFieldValue,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { openDirectorySettingsModel } from "./directory-settings-model";
const managed = { mode: "managed" } as const;
const custom = { mode: "custom", path: "/old" } as const;
function snapshot(value?: DirectoryFieldValue): ProviderInstanceSettingsSnapshot {
  return {
    fields: [{ type: "directory", key: "dir", label: "Folder" }],
    values: value ? { dir: value } : {},
    secretStatus: {},
  };
}
function open(value?: DirectoryFieldValue) {
  const writes: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const model = openDirectorySettingsModel(snapshot(value), {
    saveValue: () => new Promise<void>((resolve, reject) => writes.push({ resolve, reject })),
  });
  return { model, writes, view: () => model.getSnapshot().fieldView("dir") };
}
it("keeps a second Custom selection across delayed Managed confirmation", async () => {
  const { model, writes, view } = open(custom);
  const first = model.chooseMode("dir", "managed");
  model.chooseMode("dir", "custom");
  model.typeCustomPath("dir", "/edit");
  writes[0].resolve();
  await first;
  model.applySnapshot(snapshot(managed));
  expect(view()).toMatchObject({ mode: "custom", draft: { text: "/edit" } });
});
it("reports a refused Default even when the host started at Default", async () => {
  const { model, writes, view } = open();
  const first = model.chooseMode("dir", "managed");
  const second = model.chooseMode("dir", "default");
  model.applySnapshot(snapshot());
  writes[0].resolve();
  await first;
  model.applySnapshot(snapshot(managed));
  expect(view()?.mode).toBe("default");
  writes[1].reject(new Error("denied"));
  await second;
  expect(view()).toMatchObject({ mode: "managed", error: "denied" });
});
it("clears Managed errors and follows a snapshot before Custom save returns", async () => {
  const { model, writes, view } = open(custom);
  const first = model.chooseMode("dir", "managed");
  writes[0].reject(new Error("failed"));
  await first;
  expect(view()?.error).toBe("failed");
  model.typeCustomPath("dir", " /new ");
  const save = model.saveCustomPath("dir");
  model.applySnapshot(snapshot({ ...custom, path: "/new" }));
  expect(view()?.saving).toBe(true);
  writes[1].resolve();
  await save;
  expect(view()?.error).toBeNull();
  model.applySnapshot(snapshot());
  expect(view()?.mode).toBe("default");
});
it("protects typed text across remote changes and a rejected save", async () => {
  const { model, writes, view } = open(custom);
  model.typeCustomPath("dir", "/edit");
  model.applySnapshot(snapshot(managed));
  expect(view()?.mode).toBe("custom");
  const save = model.saveCustomPath("dir");
  writes[0].reject(new Error("failed"));
  await save;
  expect(view()).toMatchObject({ draft: { text: "/edit" }, canSave: true, error: "failed" });
});
it.each([managed, custom])(
  "follows the first changed snapshot after success including a coalesced overwrite %o",
  async (value) => {
    const { model, writes, view } = open();
    const save = model.chooseMode("dir", "managed");
    writes[0].resolve();
    await save;
    model.applySnapshot(snapshot());
    expect(view()?.mode).toBe("managed");
    model.applySnapshot(snapshot(value));
    expect(view()?.mode).toBe(value.mode);
    model.applySnapshot(snapshot());
    expect(view()?.mode).toBe("default");
  },
);
it("drops removed fields and initializes new ones", () => {
  const { model, view } = open(custom);
  model.applySnapshot({ ...snapshot(), fields: [] });
  expect(view()).toBeUndefined();
  model.applySnapshot(snapshot(managed));
  expect(view()?.mode).toBe("managed");
});
it.each([true, false])(
  "keeps a correction to the original path (save settled first: %s)",
  async (settled) => {
    const { model, writes, view } = open(custom);
    model.typeCustomPath("dir", "/new");
    const save = model.saveCustomPath("dir");
    if (settled) {
      writes[0].resolve();
      await save;
    }
    model.typeCustomPath("dir", "/old");
    model.applySnapshot(snapshot({ ...custom, path: "/new" }));
    writes[0].resolve();
    await save;
    expect(view()).toMatchObject({ draft: { text: "/old" }, canSave: true });
  },
);
it("does not publish unrelated host updates", () => {
  const { model } = open();
  const before = model.getSnapshot();
  model.applySnapshot({ ...snapshot(), values: { toggle: true } });
  expect(model.getSnapshot()).toBe(before);
});
it.each([undefined, managed])("discards a Custom preview locally for %o", (value) => {
  const { model, writes, view } = open(value);
  model.chooseMode("dir", "custom");
  const mode = value?.mode ?? "default";
  model.chooseMode("dir", mode);
  expect(writes).toHaveLength(0);
  expect(view()).toMatchObject({ mode, error: null, saving: false });
});
it.each([true, false])(
  "writes Default after previewing Custom with Managed unconfirmed (settled: %s)",
  async (settled) => {
    const { model, writes } = open();
    const first = model.chooseMode("dir", "managed");
    model.chooseMode("dir", "custom");
    if (settled) {
      writes[0].resolve();
      await first;
    }
    model.chooseMode("dir", "default");
    expect(writes).toHaveLength(2);
  },
);
it("ignores a superseded Managed failure", async () => {
  const { model, writes, view } = open();
  const first = model.chooseMode("dir", "managed");
  model.chooseMode("dir", "custom");
  writes[0].reject(new Error("failed"));
  await first;
  expect(view()).toMatchObject({ mode: "custom", error: null });
  model.chooseMode("dir", "default");
  expect(writes).toHaveLength(1);
});
it.each([true, false])(
  "keeps a trimmed Custom save across whitespace edits (reject: %s)",
  async (reject) => {
    const { model, writes, view } = open(custom);
    model.typeCustomPath("dir", "/new");
    const save = model.saveCustomPath("dir");
    model.typeCustomPath("dir", " /new ");
    expect(view()).toMatchObject({ saving: true, canSave: false });
    if (reject) writes[0].reject(new Error("failed"));
    else writes[0].resolve();
    await save;
    model.typeCustomPath("dir", "/new ");
    expect(view()).toMatchObject({
      saving: false,
      canSave: reject,
      error: reject ? "failed" : null,
    });
  },
);
