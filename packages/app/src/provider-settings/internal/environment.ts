// A provider's environment variables in config.json: how one is added, changed or removed.
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { MutationObserver, type QueryClient } from "@tanstack/react-query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";
import { askProviderInstallationAgain } from "@/data/provider-installation";

export type EnvironmentVariables = Record<string, string>;

export interface EnvironmentChange {
  /** The name the variable has, or null for a new one. */
  from: string | null;
  /** The variable as it should be, or null to remove it. */
  to: { name: string; value: string } | null;
}

/** Whether another variable has this name. The host would keep one value for the two. */
export function isVariableNameTaken(
  variables: EnvironmentVariables,
  name: string,
  from: string | null,
): boolean {
  return name !== from && Object.hasOwn(variables, name);
}

/** A renamed variable keeps its place and a new one goes last. */
function applyChange(
  variables: EnvironmentVariables,
  { from, to }: EnvironmentChange,
): EnvironmentVariables {
  const entries = Object.entries(variables);
  const found = entries.findIndex(([name]) => name === from);
  const at = found === -1 ? entries.length : found;
  const replacement: [string, string][] = to ? [[to.name, to.value]] : [];
  entries.splice(at, 1, ...replacement);
  return Object.fromEntries(entries);
}

export interface EnvironmentWriterDeps {
  serverId: string;
  providerId: string;
  /** Holds the host's config as last answered. */
  queryClient: QueryClient;
  client: Pick<DaemonClient, "patchDaemonConfig"> | null;
  /** Said when there is no host to write to, or its config has not loaded. */
  unavailableMessage: string;
}

/** Resolves once the host has stored the change. */
export function createEnvironmentWriter({
  serverId,
  providerId,
  queryClient,
  client,
  unavailableMessage,
}: EnvironmentWriterDeps): (change: EnvironmentChange) => Promise<void> {
  // The host replaces `env` whole, so a write sends every variable. The scope runs writes for one
  // host and provider one at a time, so each reads what the one before it stored.
  const scope = { id: `provider-environment:${serverId}:${providerId}` };
  return (change) => {
    const write = new MutationObserver<void, Error, EnvironmentChange>(queryClient, {
      scope,
      // The host may be on this machine or the local network while the browser reports offline.
      networkMode: "always",
      mutationFn: async (next) => {
        const config = queryClient.getQueryData<MutableDaemonConfig>(
          daemonConfigQueryKey(serverId),
        );
        // Without the stored variables, the write would erase the others.
        if (!client || !config) throw new Error(unavailableMessage);
        const env = applyChange(config.providers?.[providerId]?.env ?? {}, next);
        await patchDaemonConfig({
          client,
          queryClient,
          serverId,
          patch: { providers: { [providerId]: { env } } },
        });
        // A variable such as PATH changes which program runs, and no published setting shows it.
        askProviderInstallationAgain(queryClient, serverId, providerId);
      },
    });
    return write.mutate(change);
  };
}
