import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import {
  PLUGIN_FORGE_SERVICE_METHODS,
  type PluginForgeServiceMethod,
} from "@getpaseo/plugin/server";
import { createPluginForgeServiceProxy, type PluginForgeInvoker } from "./forge-service-proxy.js";

function makeProxy(
  invokeForge: PluginForgeInvoker["invokeForge"],
  methods: PluginForgeServiceMethod[] = [...PLUGIN_FORGE_SERVICE_METHODS],
) {
  return createPluginForgeServiceProxy({
    pluginId: "plugin",
    descriptor: {
      definition: {
        id: "acme",
        displayName: "Acme Forge",
        changeRequestAbbrev: "CR",
        changeRequestNoun: "change request",
        changeRequestNumberPrefix: "!",
        issueNumberPrefix: "#",
        signIn: null,
      },
      methods,
      authProbeCanThrow: true,
      supportsCrossRepoCheckoutWithoutRefs: false,
      hasProbeHost: true,
    },
    invoker: { invokeForge },
    logger: pino({ level: "silent" }),
  });
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStagedInvalidationProxy() {
  const first = createDeferred();
  const second = createDeferred();
  const started = [createDeferred(), createDeferred()];
  const events: string[] = [];
  let attempt = 0;
  const invokeForge = vi.fn(async (_p: string, _id: string, method: string) => {
    if (method === "invalidate") {
      const idx = attempt++;
      events.push(`start:invalidate:${idx + 1}`);
      started[idx]!.resolve();
      await (idx === 0 ? first.promise : second.promise);
      events.push(`finish:invalidate:${idx + 1}`);
      return undefined;
    }
    events.push(`invoke:${method}`);
    return method === "isAuthenticated";
  });
  return { proxy: makeProxy(invokeForge), invokeForge, first, second, started, events };
}

describe("createPluginForgeServiceProxy", () => {
  it("exposes only declared optional helpers and forwards host probes", async () => {
    const invokeForge = vi.fn(async (_p, _id, method, input) => {
      if (method === "probeHost") return input === "forge.example.com";
      if (method === "defaultCheckoutRefs") return [{ remoteRef: "refs/changes/7/head" }];
      return undefined;
    });
    const proxy = makeProxy(
      invokeForge,
      PLUGIN_FORGE_SERVICE_METHODS.filter((m) => m !== "buildPrLocalBranchName"),
    );

    expect(proxy.service.buildPrLocalBranchName).toBeUndefined();
    await expect(
      proxy.service.defaultCheckoutRefs?.({ changeRequestNumber: 7, headRef: "feature" }),
    ).resolves.toEqual([{ remoteRef: "refs/changes/7/head" }]);
    await expect(proxy.probeHost?.("forge.example.com")).resolves.toBe(true);
  });

  it("waits for queued and replacement invalidations before invoking cwd reads", async () => {
    const { proxy, first, second, started, events } = makeStagedInvalidationProxy();

    proxy.service.invalidate({ cwd: "/repo" });
    await started[0]!.promise;
    const authenticated = proxy.service.isAuthenticated({ cwd: "/repo" });
    expect(events).toEqual(["start:invalidate:1"]);

    proxy.service.invalidate({ cwd: "/repo" });
    first.resolve();
    await started[1]!.promise;
    expect(events).toEqual(["start:invalidate:1", "finish:invalidate:1", "start:invalidate:2"]);

    second.resolve();
    await expect(authenticated).resolves.toBe(true);
    expect(events).toEqual([
      "start:invalidate:1",
      "finish:invalidate:1",
      "start:invalidate:2",
      "finish:invalidate:2",
      "invoke:isAuthenticated",
    ]);
  });

  it("rejects queued reads when a replacement invalidation fails", async () => {
    const { proxy, invokeForge, first, second, started } = makeStagedInvalidationProxy();

    proxy.service.invalidate({ cwd: "/repo" });
    await started[0]!.promise;
    const authenticated = proxy.service.isAuthenticated({ cwd: "/repo" });
    proxy.service.invalidate({ cwd: "/repo" });

    first.resolve();
    await started[1]!.promise;
    second.reject(new Error("replacement invalidation failed"));

    await expect(authenticated).rejects.toThrow("replacement invalidation failed");
    expect(invokeForge.mock.calls.map(([, , method]) => method)).toEqual([
      "invalidate",
      "invalidate",
    ]);
  });

  it("fails closed after invalidation fails and recovers after a successful retry", async () => {
    let attempt = 0;
    const invokeForge = vi.fn(async (_p, _id, method) => {
      if (method === "invalidate") {
        if (++attempt === 1) throw new Error("cache invalidation failed");
        return undefined;
      }
      if (method === "searchIssuesAndPrs") {
        return { items: [], featuresEnabled: true, authState: "authenticated" };
      }
      return undefined;
    });
    const proxy = makeProxy(invokeForge);

    proxy.service.invalidate({ cwd: "/repo" });
    await expect(
      proxy.service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature" }),
    ).rejects.toThrow("cache invalidation failed");
    await expect(
      proxy.service.searchIssuesAndPrs({
        cwd: "/repo",
        query: "change",
        kinds: ["change_request"],
      }),
    ).rejects.toThrow("cache invalidation failed");
    await expect(proxy.service.getCheckDetails({ cwd: "/repo", checkRunId: 1 })).rejects.toThrow(
      "cache invalidation failed",
    );
    expect(invokeForge.mock.calls.map(([, , method]) => method)).toEqual(["invalidate"]);

    proxy.service.invalidate({ cwd: "/repo" });
    await expect(
      proxy.service.searchIssuesAndPrs({
        cwd: "/repo",
        query: "change",
        kinds: ["change_request"],
      }),
    ).resolves.toMatchObject({ authState: "authenticated" });
    expect(invokeForge.mock.calls.map(([, , method]) => method)).toEqual([
      "invalidate",
      "invalidate",
      "searchIssuesAndPrs",
    ]);
  });
});
