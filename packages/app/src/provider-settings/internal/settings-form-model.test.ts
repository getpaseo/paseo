import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { describe, expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import type { ProviderSettingsWriter, SecretUpdate, SettingWrite } from "./instance-settings";
import { openProviderSettingsForm, type ProviderSettingsFormHost } from "./settings-form-model";

const FIELDS: ProviderConfigField[] = [
  { type: "directory", key: "dir", label: "Folder" },
  {
    type: "toggle",
    key: "share",
    label: "Share",
    default: false,
    visibleWhen: { key: "dir", equals: { mode: "managed" } },
  },
  {
    type: "select",
    key: "src",
    label: "Source",
    default: "cli",
    options: [
      { value: "cli", label: "CLI" },
      { value: "key", label: "Key" },
      { value: "oauth", label: "OAuth" },
    ],
  },
  {
    type: "secret",
    key: "apiKey",
    label: "API key",
    required: true,
    visibleWhen: { key: "src", equals: "key" },
  },
  { type: "text", key: "url", label: "URL" },
];

const host = (o: Partial<ProviderSettingsFormHost> = {}): ProviderSettingsFormHost => ({
  fields: FIELDS,
  values: {},
  secretStatus: { apiKey: false },
  managedDirPath: "/managed",
  ...o,
});

function createWriter(opts: { hold?: boolean; failSecrets?: string } = {}) {
  const calls: (["secrets", readonly SecretUpdate[]] | ["values", readonly SettingWrite[]])[] = [];
  const q = {
    s: [] as ReturnType<typeof createDeferred<void>>[],
    v: [] as ReturnType<typeof createDeferred<void>>[],
  };
  let holdValues = Boolean(opts.hold);
  const hold = (list: ReturnType<typeof createDeferred<void>>[]) => {
    const d = createDeferred<void>();
    list.push(d);
    return d.promise;
  };
  const writer: ProviderSettingsWriter = {
    async saveSecrets(u) {
      calls.push(["secrets", u]);
      if (opts.hold) return hold(q.s);
      if (opts.failSecrets) throw new Error(opts.failSecrets);
    },
    async saveValues(u) {
      calls.push(["values", u]);
      if (holdValues) return hold(q.v);
    },
  };
  return { writer, calls, q, releaseValues: () => void (holdValues = false) };
}

describe("openProviderSettingsForm", () => {
  it("prunes clean reverts, clears invalid dirs, and compares host values by value", async () => {
    const f = openProviderSettingsForm(host({ values: { url: "https://old.test" } }));
    f.setSelect("src", "key");
    f.setSelect("src", "cli");
    f.setDirectoryMode("dir", "managed");
    f.setDirectoryMode("dir", "default");
    f.setText("url", "https://mine.test");
    f.setText("url", "https://old.test");
    expect(f.getState()).toMatchObject({ isDirty: false, canSave: false });

    f.applyHost(
      host({ values: { dir: { mode: "managed" }, src: "oauth", url: "https://o.test" } }),
    );
    expect(f.getState()).toMatchObject({
      isDirty: false,
      directoryModes: { dir: "managed" },
      effective: { src: "oauth" },
      textValues: { url: "https://o.test" },
    });
    f.setToggle("share", true);
    f.setToggle("share", false);
    f.setText("url", "https://final.test");
    const rec = createWriter();
    await expect(f.save(rec.writer)).resolves.toBe(true);
    expect(rec.calls).toEqual([["values", [{ key: "url", value: "https://final.test" }]]]);

    const bad = openProviderSettingsForm(host({ values: { dir: { mode: "custom", path: "" } } }));
    expect(bad.getState()).toMatchObject({ directoryModes: { dir: null }, isDirty: false });
    bad.setDirectoryMode("dir", "default");
    const rec2 = createWriter();
    await expect(bad.save(rec2.writer)).resolves.toBe(true);
    expect(rec2.calls).toEqual([["values", [{ key: "dir", value: undefined }]]]);

    const work = { mode: "custom", path: "/work" };
    const v = openProviderSettingsForm(host({ values: { dir: work, url: "a" } }));
    const rev = v.getState().revisions;
    v.applyHost(host({ values: { dir: { ...work }, url: "b" }, secretStatus: { apiKey: true } }));
    expect(v.getState().revisions.dir ?? 0).toBe(rev.dir ?? 0);
    expect(v.getState().revisions.url).toBe((rev.url ?? 0) + 1);
    v.applyHost(host({ values: { dir: { mode: "custom", path: "/other" }, url: "b" } }));
    expect(v.getState().revisions.dir).toBe((rev.dir ?? 0) + 1);
  });

  it("drops whitespace-only edits so later host updates are not overwritten", async () => {
    const f = openProviderSettingsForm(
      host({ values: { url: "https://old.test", dir: { mode: "custom", path: "/work" } } }),
    );
    f.setText("url", "https://old.test ");
    f.setDirectoryPath("dir", " /work ");
    expect(f.getState()).toMatchObject({ isDirty: false, canSave: false });

    f.applyHost(
      host({ values: { url: "https://new.test", dir: { mode: "custom", path: "/other" } } }),
    );
    expect(f.getState()).toMatchObject({
      isDirty: false,
      textValues: { url: "https://new.test", dir: "/other" },
    });

    f.setSelect("src", "oauth");
    const rec = createWriter();
    await expect(f.save(rec.writer)).resolves.toBe(true);
    expect(rec.calls).toEqual([["values", [{ key: "src", value: "oauth" }]]]);
  });

  it("clears hidden conditional drafts and keeps unset selects unset", async () => {
    const f = openProviderSettingsForm(host());
    f.setSelect("src", "key");
    f.setSecretText("apiKey", "sk-abandoned");
    f.setSelect("src", "cli");
    f.setDirectoryMode("dir", "managed");
    f.setToggle("share", true);
    f.setDirectoryMode("dir", "default");
    expect(f.getState().isDirty).toBe(false);

    f.setText("url", "https://gw.test");
    const rec = createWriter();
    await expect(f.save(rec.writer)).resolves.toBe(true);
    expect(rec.calls).toEqual([["values", [{ key: "url", value: "https://gw.test" }]]]);
    f.setSelect("src", "key");
    expect(f.getState().textValues.apiKey).toBe("");
    f.setDirectoryMode("dir", "managed");
    expect(f.getState().effective.share).toBe(false);

    const fields: ProviderConfigField[] = [
      { type: "select", key: "region", label: "Region", options: [{ value: "", label: "Auto" }] },
      { type: "text", key: "ep", label: "Ep", visibleWhen: { key: "region", equals: "" } },
    ];
    const u = openProviderSettingsForm(host({ fields, values: {} }));
    expect(u.getState().effective.region).toBeUndefined();
    expect(u.getState().visibleFields.map((x) => x.key)).toEqual(["region"]);
    u.setSelect("region", "");
    expect(u.getState().visibleFields.map((x) => x.key)).toEqual(["region", "ep"]);
  });

  it("writes secrets before config, stays dirty in flight, and retries only failed stage", async () => {
    const f = openProviderSettingsForm(host());
    f.setSelect("src", "key");
    f.setSecretText("apiKey", "  sk-live  ");
    f.setText("url", " https://api.z.ai ");
    const rec = createWriter({ hold: true });
    const first = f.save(rec.writer);
    expect(f.getState()).toMatchObject({ isSaving: true, isDirty: true, canSave: false });
    expect(rec.calls).toEqual([["secrets", [{ key: "apiKey", value: "sk-live" }]]]);

    rec.q.s[0]?.resolve();
    await expect.poll(() => rec.calls.length).toBe(2);
    expect(f.getState()).toMatchObject({ isSaving: true, isDirty: true });

    rec.q.v[0]?.reject(new Error("Config is read-only"));
    await expect(first).resolves.toBe(false);
    expect(f.getState()).toMatchObject({
      isSaving: false,
      error: "Config is read-only",
      isDirty: true,
      canSave: true,
      textValues: { apiKey: "", url: " https://api.z.ai " },
      secretStatus: { apiKey: true },
    });

    rec.releaseValues();
    await expect(f.save(rec.writer)).resolves.toBe(true);
    expect(rec.calls[2]).toEqual([
      "values",
      [
        { key: "src", value: "key" },
        { key: "url", value: "https://api.z.ai" },
      ],
    ]);
    expect(f.getState()).toMatchObject({
      isDirty: false,
      error: null,
      textValues: { url: "https://api.z.ai" },
    });
  });

  it("preserves drafts on secret refusal, supports clear Undo, and blocks empty Custom paths", async () => {
    const f = openProviderSettingsForm(host());
    f.setSelect("src", "key");
    f.setSecretText("apiKey", "sk-fail");
    const bad = createWriter({ failSecrets: "Read-only" });
    await expect(f.save(bad.writer)).resolves.toBe(false);
    expect(bad.calls).toEqual([["secrets", [{ key: "apiKey", value: "sk-fail" }]]]);
    expect(f.getState()).toMatchObject({ error: "Read-only", isDirty: true });

    const s = openProviderSettingsForm(
      host({ values: { src: "key" }, secretStatus: { apiKey: true } }),
    );
    s.clearSecret("apiKey");
    expect(s.getState().pendingSecretClears.apiKey).toBe(true);
    s.undoClearSecret("apiKey");
    expect(s.getState().isDirty).toBe(false);
    s.clearSecret("apiKey");
    const ok = createWriter();
    await expect(s.save(ok.writer)).resolves.toBe(true);
    expect(ok.calls).toEqual([["secrets", [{ key: "apiKey", value: null }]]]);

    const d = openProviderSettingsForm(host());
    d.setDirectoryMode("dir", "custom");
    d.setText("url", "https://gw.test");
    expect(d.getState()).toMatchObject({ isDirty: true, canSave: false });
    d.setDirectoryPath("dir", "/mine");
    expect(d.getState().canSave).toBe(true);
    d.applyHost(
      host({ values: { dir: { mode: "custom", path: "/mine" }, url: "https://gw.test" } }),
    );
    expect(d.getState().isDirty).toBe(false);
    d.applyHost(host({ values: { dir: { mode: "managed" }, url: "https://gw.test" } }));
    expect(d.getState().directoryModes.dir).toBe("managed");
  });
});
