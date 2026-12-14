import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { PluginSecretStore } from "./secrets.js";
import { PluginSettingsStore } from "./settings/index.js";

const directories: string[] = [];

async function createStore() {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-secrets-"));
  directories.push(directory);
  return { directory, store: new PluginSecretStore(directory) };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("PluginSecretStore", () => {
  it("round-trips, lists, deletes, validates keys, writes 0o600, and serializes concurrent writes", async () => {
    const { directory, store } = await createStore();
    expect(await store.get("api-token")).toBeNull();
    expect(await store.has("api-token")).toBe(false);

    await store.set("api-token", "secret-value");
    expect(await store.get("api-token")).toBe("secret-value");
    expect(await store.has("api-token")).toBe(true);
    const file = path.join(directory, "_secrets.json");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ "api-token": "secret-value" });

    await store.delete("api-token");
    expect(await store.get("api-token")).toBeNull();
    expect(await store.keys()).toEqual([]);

    await Promise.all([store.set("b", "2"), store.set("a", "1"), store.set("c", "3")]);
    expect(await store.keys()).toEqual(["a", "b", "c"]);

    await expect(store.set("../escape", "x")).rejects.toThrow("Invalid plugin secret key");
    await expect(store.get("Token")).rejects.toThrow("Invalid plugin secret key");
  });

  it("recovers from corrupt storage and isolates from a settings document named secrets", async () => {
    const { directory, store } = await createStore();
    await writeFile(path.join(directory, "_secrets.json"), "{not json", "utf8");
    expect(await store.get("api-token")).toBeNull();
    await store.set("api-token", "secret-value");

    const settings = new PluginSettingsStore(directory, () => {}).register(
      defineSettings({
        id: "secrets",
        scope: "host",
        version: 1,
        schema: z.object({ label: z.string().default("") }),
      }),
    );
    expect(await settings.read.handle()).toMatchObject({ status: "ready", revision: "missing" });
    await settings.write.handle({ revision: "missing", values: { label: "client write" } });
    expect(await store.get("api-token")).toBe("secret-value");
  });

  it("migrates legacy secrets.json once without touching settings envelopes", async () => {
    const legacyCase = await createStore();
    const legacy = path.join(legacyCase.directory, "secrets.json");
    await writeFile(legacy, JSON.stringify({ "api-token": "legacy-value" }), "utf8");
    expect(await legacyCase.store.get("api-token")).toBe("legacy-value");
    await expect(access(legacy)).rejects.toThrow();
    const moved = path.join(legacyCase.directory, "_secrets.json");
    expect((await stat(moved)).mode & 0o777).toBe(0o600);

    const envelopeCase = await createStore();
    const doc = JSON.stringify({ version: 1, values: { label: "not a secret" } });
    await writeFile(path.join(envelopeCase.directory, "secrets.json"), doc, "utf8");
    expect(await envelopeCase.store.keys()).toEqual([]);
    await envelopeCase.store.set("api-token", "secret-value");
    expect(await readFile(path.join(envelopeCase.directory, "secrets.json"), "utf8")).toBe(doc);
  });
});
