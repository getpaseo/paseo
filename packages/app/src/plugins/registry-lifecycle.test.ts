import { Session } from "node:inspector/promises";
import { getPluginClientApi } from "./client-state/api";
import { filePanelTitle } from "@/file-panels/choice/presentation";
import { i18n } from "@/i18n/i18next";
import { createPluginHosts } from "./hosts";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PaseoApi } from "@getpaseo/client";
import { expect, test } from "vitest";
import { PluginRegistry } from "./registry";

const audio = { play: async () => 0 };

/** A host client that records open event observations by their first event name. */
function observingClient(name = "c1") {
  const open = new Set<string>();
  const client = {
    observeEvents(events: string[]) {
      const [eventName] = events;
      open.add(eventName);
      return {
        subscriptionId: eventName,
        ready: Promise.resolve({ subscriptionId: eventName }),
        subscribe: () => () => undefined,
        release: async () => {
          open.delete(eventName);
        },
      };
    },
    invokePluginRpc: async (_pluginId: string, method: string, input: unknown) => ({
      from: name,
      method,
      input,
    }),
    getDaemonConfig: async () => ({
      requestId: `cfg-${name}`,
      config: { pluginsEnabled: true },
    }),
  } as unknown as DaemonClient;
  return { client, open };
}

function registry(
  localeSource: import("@getpaseo/plugin/client/host").PluginLocaleSource = {
    getLocale: () => "en",
    subscribe: () => () => {},
  },
  isExecutionApproved: ((serverId: string, pluginId: string) => boolean) | null = null,
) {
  const setupClients = new Map<string, PaseoApi>();
  const plugins = new PluginRegistry({
    localeSource,
    version: "0.8.0",
    isExecutionApproved,
    createRuntime: (installation) => {
      expect(installation.composerSections).toEqual([]);
      setupClients.set(installation.id, installation.paseo);
      return {
        hosts: createPluginHosts(
          {
            getHosts: () => [],
            getSnapshot: () => null,
            subscribeAll: () => () => {},
            subscribeHostList: () => () => {},
          },
          installation.lifetime.signal,
        ),
        paseo: getPluginClientApi(installation).paseo,
        i18n: installation.i18n,
        rpc: async () => {
          throw new Error("Unexpected plugin RPC");
        },
        openScreen: () => {},
        openSurface: () => {},
        composers: () => [],
        openSettings: () => {},
        playAudio: async () => {},
        workspaceLayout: () => {
          throw new Error("Layouts are not used here");
        },
        openPanel: () => {},
        addComposerPill: () => ({ update() {}, remove() {} }),
        addHeaderButton: () => ({ update() {}, remove() {} }),
        subscribe: () => {
          throw new Error("Subscriptions are not used here");
        },
      };
    },
  });
  return { ...observingClient(), plugins, setupClients };
}

/** A plugin whose setup opens an observation named after it and never releases it. */
function catalog(id: string, body = "return function() {};") {
  return {
    id,
    requirements: { paseo: ">=0.8.0" },
    clientBundle: `(function() { return { default: function(plugin) { plugin.paseo.observeEvents(["${id}"]); ${body} } }; })`,
  };
}

test("composer sections follow execution approval, replacement and removal", async () => {
  let approved = false;
  const h = registry(undefined, () => approved);
  const entry = catalog(
    "suggestions",
    `
    plugin.addComposerSection({ id: "replies", Component: function Replies() { return null; } });
    return function() {};
  `,
  );
  try {
    h.plugins.installCatalog("host", [entry], { client: h.client, audio });
    expect(h.plugins.getSnapshot()).toEqual([]);
    expect(h.open.size).toBe(0);

    approved = true;
    h.plugins.installCatalog("host", [entry], { client: h.client, audio });
    const [first] = h.plugins.getSnapshot();
    expect(first.composerSections.map(({ id }) => id)).toEqual(["replies"]);
    h.plugins.installCatalog("host", [entry], { client: h.client, audio });
    expect(h.plugins.getSnapshot()[0]).toBe(first);

    h.plugins.installCatalog("host", [entry], {
      client: h.client,
      audio,
      replacePluginId: entry.id,
    });
    const [replacement] = h.plugins.getSnapshot();
    expect(replacement).not.toBe(first);
    expect(first.lifetime.signal.aborted).toBe(true);
    expect(replacement.composerSections.map(({ id }) => id)).toEqual(["replies"]);

    approved = false;
    h.plugins.pruneDisallowed("host");
    expect(h.plugins.getSnapshot()).toEqual([]);
    expect(replacement.lifetime.signal.aborted).toBe(true);
    await expect.poll(() => h.open.size).toBe(0);
  } finally {
    h.plugins.removeHost("host");
  }
});

test("setup and every surface share the installation's one Paseo client", () => {
  const h = registry();
  h.plugins.installCatalog("host", [catalog("deploys")], { client: h.client, audio });

  const [installation] = h.plugins.getSnapshot();
  expect(h.setupClients.get("deploys")).toBe(installation.paseo);
  expect(h.open).toEqual(new Set(["deploys"]));
});

test("teardown ends every subscription the plugin still holds", async () => {
  const h = registry();
  h.plugins.installCatalog("host", [catalog("disabled"), catalog("kept")], {
    client: h.client,
    audio,
  });
  expect(h.open).toEqual(new Set(["disabled", "kept"]));

  // Disabling one plugin removes it from the catalog.
  h.plugins.installCatalog("host", [catalog("kept")], { client: h.client, audio });
  await expect.poll(() => [...h.open]).toEqual(["kept"]);

  h.plugins.removeHost("host");
  await expect.poll(() => h.open.size).toBe(0);
});

test("reloading a plugin ends the old installation's subscriptions", async () => {
  const h = registry();
  h.plugins.installCatalog("host", [catalog("reloaded")], { client: h.client, audio });
  const [first] = h.plugins.getSnapshot();

  h.plugins.installCatalog("host", [catalog("reloaded")], {
    client: h.client,
    audio,
    replacePluginId: "reloaded",
  });

  const [second] = h.plugins.getSnapshot();
  expect(second).not.toBe(first);
  expect(second.paseo).not.toBe(first.paseo);
  await expect(first.paseo.dispose()).resolves.toBeUndefined();
  expect(() => first.paseo.observeEvents(["project.update"])).toThrow("Paseo API is disposed");
  expect(h.open).toEqual(new Set(["reloaded"]));
});

test("failed plugin initialization ends the subscriptions it opened", async () => {
  const h = registry();
  h.plugins.installCatalog("host", [catalog("failed", 'throw new Error("setup failed");')], {
    client: h.client,
    audio,
  });
  await expect.poll(() => h.open.size).toBe(0);
  expect(h.plugins.getSnapshot()).toEqual([]);
});

test("unloading ends the subscriptions even when plugin cleanup throws, preserving another plugin", async () => {
  const h = registry();
  const failing = catalog("failing", 'return function() { throw new Error("cleanup failed"); };');
  const surviving = catalog("surviving", "return function() {};");
  h.plugins.installCatalog("host", [failing, surviving], { client: h.client, audio });
  h.plugins.installCatalog("host", [surviving], { client: h.client, audio });
  await expect.poll(() => [...h.open]).toEqual(["surviving"]);
  expect(h.plugins.getSnapshot().map((plugin) => plugin.id)).toEqual(["surviving"]);
  h.plugins.removeHost("host");
  await expect.poll(() => h.open.size).toBe(0);
});

test("an invalid async client entry is disposed and its rejected continuation is observed", async () => {
  const h = registry();
  h.plugins.installCatalog(
    "host",
    [catalog("async-entry", 'return Promise.reject(new Error("asynchronous setup failed"));')],
    { client: h.client, audio },
  );
  await expect.poll(() => h.open.size).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.plugins.getSnapshot()).toEqual([]);
});

test("locale snapshots preserve installation state and observations, then release locale subscriptions", async () => {
  let locale = "en";
  const listeners = new Set<() => void>();
  const h = registry({
    getLocale: () => locale,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
  const translated = {
    ...catalog("notes"),
    clientBundle: `(function(require) {
    const {defineTranslations} = require("@getpaseo/plugin/client");
    const messages = defineTranslations({resources:{en:{title:"Notes"},"zh-CN":{title:"笔记"}}});
    return {default(plugin) {
      plugin.paseo.observeEvents(["notes"]);
      plugin.addScreen({id:"notes",title:messages.message("title"),Component:function Notes(){return null;}});
      plugin.addFilePanel({id:"notes",title:messages.message("title"),icon:"FileText",files:{extensions:["notes"]},Component:function NotesFile(){return null;}});
      return function(){};
    }};
  })`,
  };
  h.plugins.installCatalog("host", [translated], { client: h.client, audio });
  expect(h.plugins.getEvaluationError("host", "notes")).toBeUndefined();
  const [before] = h.plugins.getSnapshot();
  function fileTitle(plugin: typeof before) {
    const contribution = plugin.filePanels[0];
    return filePanelTitle(i18n.t, {
      id: "plugin:notes/notes",
      builtin: false,
      files: contribution.files,
      plugin,
      contribution,
    });
  }
  expect(fileTitle(before)).toBe("Notes");
  expect(before.locale).toBe("en");
  expect(
    before.i18n.resolve(
      before.surfaces[0].title as import("@getpaseo/plugin/client").PluginText,
      before.locale,
    ),
  ).toBe("Notes");
  locale = "zh-CN";
  for (const listener of listeners) listener();
  const [after] = h.plugins.getSnapshot();
  expect(after.locale).toBe("zh-CN");
  expect(fileTitle(after)).toBe("笔记");
  expect(fileTitle(before)).toBe("Notes");
  expect(after.filePanels[0].Component).toBe(before.filePanels[0].Component);
  expect(
    after.i18n.resolve(
      after.surfaces[0].title as import("@getpaseo/plugin/client").PluginText,
      after.locale,
    ),
  ).toBe("笔记");
  expect(after.lifetime).toBe(before.lifetime);
  expect(after.queryClient).toBe(before.queryClient);
  expect(after.paseo).toBe(before.paseo);
  expect(after.surfaces[0].Component).toBe(before.surfaces[0].Component);
  expect(h.open).toEqual(new Set(["notes"]));
  const translatedSnapshot = h.plugins.getSnapshot();
  h.plugins.installCatalog("host", [translated], { client: h.client, audio });
  expect(h.plugins.getSnapshot()).toBe(translatedSnapshot);
  expect(h.plugins.getSnapshot()[0].locale).toBe("zh-CN");
  expect(h.plugins.getSnapshot()[0].i18n).toBe(before.i18n);
  h.plugins.removeHost("host");
  expect(listeners.size).toBe(0);
  await expect.poll(() => h.open.size).toBe(0);
});

test("reloading a plugin releases the previous installation", async () => {
  const h = registry();
  const options = { client: h.client, audio };
  const entry = catalog("reloaded");
  h.plugins.installCatalog("host", [entry], options);
  // The published snapshot is a copy. Its lifetime belongs to the installation itself.
  const previous = new WeakRef(h.plugins.getSnapshot()[0]!.lifetime);

  h.plugins.installCatalog("host", [entry], { ...options, replacePluginId: entry.id });
  expect(h.plugins.getSnapshot()[0]?.lifetime).not.toBe(previous.deref());

  const inspector = new Session();
  inspector.connect();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await inspector.post("HeapProfiler.collectGarbage");
    expect(previous.deref() === undefined).toBe(true);
    expect(h.plugins.getSnapshot()).toHaveLength(1);
  } finally {
    inspector.disconnect();
    h.plugins.removeHost("host");
  }
});

test("preserves unchanged installations and QueryClient cache across client swaps and routes calls to the new client", async () => {
  const h = registry();
  const entry = catalog("deploys");
  h.plugins.installCatalog("host", [entry], { client: h.client, audio });
  const [first] = h.plugins.getSnapshot();
  first!.queryClient.setQueryData(["counter"], 7);
  expect(h.open).toEqual(new Set(["deploys"]));
  await expect(first!.invoke("ping", { n: 1 })).resolves.toEqual({
    from: "c1",
    method: "ping",
    input: { n: 1 },
  });

  const next = observingClient("c2");
  h.plugins.installCatalog("host", [entry], { client: next.client, audio });

  const [second] = h.plugins.getSnapshot();
  expect(second).toBe(first);
  expect(second!.lifetime.signal.aborted).toBe(false);
  expect(second!.queryClient).toBe(first!.queryClient);
  expect(second!.queryClient.getQueryData(["counter"])).toBe(7);
  await expect.poll(() => h.open.size).toBe(0);
  expect(next.open).toEqual(new Set(["deploys"]));
  await expect(second!.invoke("ping", { n: 2 })).resolves.toEqual({
    from: "c2",
    method: "ping",
    input: { n: 2 },
  });
  await expect(second!.paseo.config.get()).resolves.toMatchObject({ requestId: "cfg-c2" });

  h.plugins.removeHost("host");
  await expect.poll(() => next.open.size).toBe(0);
});
