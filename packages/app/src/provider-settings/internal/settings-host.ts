import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import {
  MutableDaemonConfigSchema,
  type GetProvidersSnapshotResponseMessage,
  type MutableDaemonConfig,
  type MutableDaemonConfigPatch,
} from "@getpaseo/protocol/messages";
import { QueryClient } from "@tanstack/react-query";

import { daemonConfigQueryKey } from "@/data/daemon-config";
import { createProviderSettingsWriter } from "./instance-settings";

type Stored = Record<string, unknown>;

/**
 * A host that answers each config patch only when told to. `read` picks what `sent` records of
 * each patch.
 */
export function configHost<Sent>(
  providers: Record<string, Stored>,
  read: (patch: MutableDaemonConfigPatch) => Sent,
) {
  const queryClient = new QueryClient();
  const key = daemonConfigQueryKey("host");
  const parse = (held: Record<string, Stored>) =>
    MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false }, providers: held });
  let held = providers;
  queryClient.setQueryData(key, parse(held));
  const sent: Sent[] = [];
  const answers: ((error?: string) => void)[] = [];
  const patchDaemonConfig = (patch: MutableDaemonConfigPatch) =>
    new Promise<{ requestId: string; config: MutableDaemonConfig }>((resolve, reject) => {
      sent.push(read(patch));
      answers.push((error) => {
        if (error) {
          reject(new Error(error));
          return;
        }
        const patched = Object.entries(patch.providers ?? {}).map(
          ([id, fields]) => [id, { ...held[id], ...fields }] as const,
        );
        held = { ...held, ...Object.fromEntries(patched) };
        resolve({ requestId: "patch", config: parse(held) });
      });
    });
  return { queryClient, key, parse, sent, answers, client: { patchDaemonConfig } };
}

/** A host with one Claude instance, which also answers for its secrets and provider snapshot. */
export function hostWith(stored: Stored) {
  const {
    queryClient,
    key,
    parse,
    sent,
    answers,
    client: configClient,
  } = configHost(
    { "claude-work": { instanceSettings: stored } },
    (patch) => patch.providers?.["claude-work"]?.instanceSettings,
  );
  const config = (instanceSettings: Record<string, unknown> | undefined) =>
    parse({ "claude-work": { instanceSettings } });
  const secrets: unknown[] = [];
  let secretReply: Promise<void> | undefined;
  /** Keeps secret writes unanswered until the returned function is called. */
  const holdSecretReplies = () => {
    let release = () => {};
    secretReply = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  };
  let secretRefusal: string | null = null;
  /** Makes the host answer secret writes with this error. */
  const refuseSecrets = (error: string | null) => {
    secretRefusal = error;
  };
  /** One entry per snapshot the app asked for; calling it answers that request. */
  const snapshots: ((generatedAt: string, entries?: ProviderSnapshotEntry[]) => void)[] = [];
  const client = {
    ...configClient,
    getProvidersSnapshot: () =>
      new Promise<GetProvidersSnapshotResponseMessage["payload"]>((resolve) => {
        snapshots.push((generatedAt, entries = []) =>
          resolve({ requestId: "snapshot", entries, generatedAt }),
        );
      }),
    setProviderInstanceSecrets: async (provider: string, updates: unknown) => {
      secrets.push([provider, updates]);
      await secretReply;
      return { requestId: "secrets", provider, secretStatus: {}, error: secretRefusal };
    },
  };
  const writer = () =>
    createProviderSettingsWriter({
      serverId: "host",
      providerId: "claude-work",
      queryClient,
      client,
      unavailableMessage: "Host disconnected",
    });
  return {
    client,
    config,
    queryClient,
    key,
    sent,
    answers,
    secrets,
    holdSecretReplies,
    refuseSecrets,
    snapshots,
    writer,
  };
}
