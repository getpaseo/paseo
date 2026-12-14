import type pino from "pino";
import type {
  PluginForgeServerProviderDescriptor,
  PluginForgeServiceMethod,
} from "@getpaseo/plugin/server";
import type { ForgeService, PullRequestCheckoutRef } from "../../services/forge-service.js";

export interface PluginForgeInvoker {
  invokeForge(
    pluginId: string,
    providerId: string,
    method: PluginForgeServiceMethod | "probeHost",
    input: unknown,
  ): Promise<unknown>;
}

export interface PluginForgeServiceProxy {
  service: ForgeService;
  probeHost?: (host: string) => Promise<boolean>;
}

const CWD_METHODS: readonly (PluginForgeServiceMethod & keyof ForgeService)[] = [
  "listPullRequests",
  "listIssues",
  "getPullRequest",
  "getPullRequestHeadRef",
  "getPullRequestCheckoutTarget",
  "getCurrentPullRequestStatus",
  "getPullRequestTimeline",
  "getCheckDetails",
  "searchIssuesAndPrs",
  "createPullRequest",
  "mergePullRequest",
  "enablePullRequestAutoMerge",
  "disablePullRequestAutoMerge",
  "isAuthenticated",
];

export function createPluginForgeServiceProxy(options: {
  pluginId: string;
  descriptor: PluginForgeServerProviderDescriptor;
  invoker: PluginForgeInvoker;
  logger: pino.Logger;
}): PluginForgeServiceProxy {
  const providerId = options.descriptor.definition.id;
  const pendingInvalidations = new Map<string, Promise<void>>();
  const invoke = (method: PluginForgeServiceMethod | "probeHost", input: unknown) =>
    options.invoker.invokeForge(options.pluginId, providerId, method, input);

  async function waitForInvalidation(cwd: string): Promise<void> {
    while (true) {
      const pending = pendingInvalidations.get(cwd);
      if (!pending) return;
      try {
        await pending;
      } catch (error) {
        if (pendingInvalidations.get(cwd) !== pending) continue;
        throw error;
      }
      if (pendingInvalidations.get(cwd) === pending) return;
    }
  }

  const service = {
    authProbeCanThrow: options.descriptor.authProbeCanThrow,
    supportsCrossRepoCheckoutWithoutRefs: options.descriptor.supportsCrossRepoCheckoutWithoutRefs,
    ...Object.fromEntries(
      CWD_METHODS.map((method) => [
        method,
        async (input: { cwd: string }) => {
          await waitForInvalidation(input.cwd);
          return invoke(method, input);
        },
      ]),
    ),
    invalidate(input: { cwd: string }): void {
      const pending = (pendingInvalidations.get(input.cwd) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => invoke("invalidate", input))
        .then(() => undefined);
      pendingInvalidations.set(input.cwd, pending);
      void pending.then(
        () => {
          if (pendingInvalidations.get(input.cwd) === pending)
            pendingInvalidations.delete(input.cwd);
          return undefined;
        },
        (error) => {
          options.logger.warn(
            { err: error, pluginId: options.pluginId, providerId, cwd: input.cwd },
            "Plugin forge invalidation failed",
          );
          return undefined;
        },
      );
    },
  } as unknown as ForgeService;

  if (options.descriptor.methods.includes("defaultCheckoutRefs")) {
    service.defaultCheckoutRefs = (input) =>
      invoke("defaultCheckoutRefs", input) as Promise<PullRequestCheckoutRef[]>;
  }
  if (options.descriptor.methods.includes("buildPrLocalBranchName")) {
    service.buildPrLocalBranchName = (input) =>
      invoke("buildPrLocalBranchName", input) as Promise<string | undefined>;
  }
  if (options.descriptor.methods.includes("dispose")) {
    service.dispose = async () => {
      await invoke("dispose", undefined);
    };
  }

  return {
    service,
    ...(options.descriptor.hasProbeHost
      ? { probeHost: async (host: string) => (await invoke("probeHost", host)) === true }
      : {}),
  };
}
