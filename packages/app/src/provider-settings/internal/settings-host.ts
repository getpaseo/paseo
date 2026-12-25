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

/** A host that answers each config patch and snapshot request only when told to. */
export function hostWith(stored: Stored) {
  const queryClient = new QueryClient();
  const key = daemonConfigQueryKey("host");
  const config = (instanceSettings: Record<string, unknown> | undefined) =>
    MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: false },
      providers: { "claude-work": { instanceSettings } },
    });
  queryClient.setQueryData(key, config(stored));
  const sent: unknown[] = [];
  const answers: ((error?: string) => void)[] = [];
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
  /** One entry per snapshot the app asked for; calling it answers that request. */
  const snapshots: ((generatedAt: string, entries?: ProviderSnapshotEntry[]) => void)[] = [];
  const client = {
    getProvidersSnapshot: () =>
      new Promise<GetProvidersSnapshotResponseMessage["payload"]>((resolve) => {
        snapshots.push((generatedAt, entries = []) =>
          resolve({ requestId: "snapshot", entries, generatedAt }),
        );
      }),
    patchDaemonConfig: (patch: MutableDaemonConfigPatch) =>
      new Promise<{ requestId: string; config: MutableDaemonConfig }>((resolve, reject) => {
        const next = patch.providers?.["claude-work"]?.instanceSettings;
        sent.push(next);
        answers.push((error) => {
          if (error) {
            reject(new Error(error));
            return;
          }
          resolve({ requestId: "patch", config: config(next) });
        });
      }),
    setProviderInstanceSecrets: async (provider: string, updates: unknown) => {
      secrets.push([provider, updates]);
      await secretReply;
      return { requestId: "secrets", provider, secretStatus: {}, error: null };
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
  return { config, queryClient, key, sent, answers, secrets, holdSecretReplies, snapshots, writer };
}
