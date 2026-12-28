import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import {
  makeOwnerIpcClient,
  makeTestDaemonClient,
  writeTestPlugin,
} from "../plugins/test-fixtures/access-e2e-harness.js";
import { createPushNotifications, type PushPayload } from "../push/index.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const VERSION = resolveDaemonVersion(import.meta.url);

const EVERY_NOTIFICATION: NotificationPreferences = {
  ...DEFAULT_NOTIFICATION_PREFERENCES,
  events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events, agentFinished: true },
};

const OWNER_PHONE = "ExponentPushToken[owner]";
const ALICE_PHONE = "ExponentPushToken[alice]";
const BOB_PHONE = "ExponentPushToken[bob]";

interface Delivery {
  tokens: string[];
  payload: PushPayload;
}

/** One daemon, three people: the owner, Alice (only dirA) and Bob (only dirB). */
interface SharedHost {
  daemon: TestPaseoDaemon;
  dirA: string;
  dirB: string;
  deliveries: Delivery[];
  pushTokensFile: string;
  owner: DaemonClient;
  signIn(person: "alice" | "bob"): Promise<DaemonClient>;
}

let host: SharedHost;
let clients: DaemonClient[];

async function startSharedHost(): Promise<SharedHost> {
  const root = await createTempDir("paseo-shared-host-");
  const dirA = path.join(root, "dirA");
  const dirB = path.join(root, "dirB");
  await Promise.all([mkdir(dirA), mkdir(dirB)]);

  const pluginDir = await writeTestPlugin(
    "team",
    VERSION,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginNotificationSendInput, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const notify = defineRpc({
  name: "notify",
  permissions: ["daemon.manage"],
  input: z.unknown(),
  output: z.unknown(),
});
const directories: Record<string, string> = {
  alice: ${JSON.stringify(dirA)},
  bob: ${JSON.stringify(dirB)},
};

export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator({
    id: "team-idp",
    async authenticate(conn) {
      const subject = String(conn.auth?.payload?.token ?? "");
      const directory = directories[subject];
      if (!directory) return { type: "abstain" };
      return {
        type: "authenticated",
        identity: {
          type: "external",
          provider: "oidc",
          subject,
          label: subject,
          permissions: ["daemon.read", "workspace.read", "workspace.write"],
        },
        scope: { pathPrefixes: [directory] },
      };
    },
  });
  server.handle(notify, (input) => server.notifications.send(input as PluginNotificationSendInput));
  return () => {};
}`,
  );

  const deliveries: Delivery[] = [];
  const pushTokensFile = path.join(
    await createTempDir("paseo-shared-host-push-"),
    "push-tokens.json",
  );
  const daemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    auth: { password: hashDaemonPassword("owner-pw") },
    plugins: { team: { source: "directory", path: pluginDir, enabled: true } },
    pushNotifications: createPushNotifications({
      logger: pino({ level: "silent" }),
      filePath: pushTokensFile,
      deliver: async (tokens, payload) => {
        deliveries.push({ tokens: [...tokens].sort(), payload });
      },
    }),
  });

  const owner = makeOwnerIpcClient(daemon.ownerEndpoint!, VERSION, "owner");
  clients.push(owner);
  await owner.connect();
  return {
    daemon,
    dirA,
    dirB,
    deliveries,
    pushTokensFile,
    owner,
    async signIn(person) {
      const client = makeTestDaemonClient(`ws://127.0.0.1:${daemon.port}/ws`, VERSION, person, {
        pluginAuth: { payload: { token: person } },
      });
      clients.push(client);
      await client.connect();
      return client;
    },
  };
}

/** Requests on one connection are handled in order, so the reply proves the token was handled. */
async function registerPhone(client: DaemonClient, token: string): Promise<void> {
  client.registerPushToken(token, EVERY_NOTIFICATION);
  await client.fetchAgents();
}

async function finishAgentIn(cwd: string): Promise<string> {
  const agent = await host.owner.createAgent({ provider: "claude", model: "haiku", cwd });
  await host.owner.sendMessage(agent.id, "Say 'hello' and nothing else");
  return agent.id;
}

async function nextDelivery(): Promise<Delivery> {
  await expect.poll(() => host.deliveries.length, { timeout: 15_000 }).toBeGreaterThan(0);
  return host.deliveries.shift()!;
}

beforeEach(async () => {
  clients = [];
  host = await startSharedHost();
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  await host.daemon.close();
}, 30_000);

test("a finished agent reaches only the phones of people who can open its workspace", async () => {
  await registerPhone(host.owner, OWNER_PHONE);
  await registerPhone(await host.signIn("alice"), ALICE_PHONE);
  await registerPhone(await host.signIn("bob"), BOB_PHONE);

  await finishAgentIn(host.dirB);
  expect((await nextDelivery()).tokens).toEqual([BOB_PHONE, OWNER_PHONE]);

  await finishAgentIn(host.dirA);
  expect((await nextDelivery()).tokens).toEqual([ALICE_PHONE, OWNER_PHONE]);
}, 60_000);

test("someone else watching an agent does not silence your phone", async () => {
  await registerPhone(host.owner, OWNER_PHONE);
  const bob = await host.signIn("bob");
  await registerPhone(bob, BOB_PHONE);
  await bob.observeEvents(["agent_attention_required"], { notifications: true }).ready;

  const agent = await host.owner.createAgent({
    provider: "claude",
    model: "haiku",
    cwd: host.dirB,
  });
  bob.sendHeartbeat({
    deviceType: "web",
    focusedAgentId: agent.id,
    lastActivityAt: new Date().toISOString(),
    appVisible: true,
  });
  await bob.fetchAgents();
  await host.owner.sendMessage(agent.id, "Say 'hello' and nothing else");

  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);
}, 60_000);

test("evicting an account stops pushes to its phone while the phone is offline", async () => {
  await registerPhone(host.owner, OWNER_PHONE);
  const bob = await host.signIn("bob");
  await registerPhone(bob, BOB_PHONE);
  await bob.close();

  await finishAgentIn(host.dirB);
  expect((await nextDelivery()).tokens).toEqual([BOB_PHONE, OWNER_PHONE]);

  const { accounts } = await host.owner.listAccessAccounts();
  const bobAccount = accounts.find((account) => account.label === "bob");
  await host.owner.evictAccessSessions({ accountId: bobAccount!.id });

  await finishAgentIn(host.dirB);
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);
}, 60_000);

test("an eviction that cannot be saved is reported, and still ends the connection and the pushes", async () => {
  await registerPhone(host.owner, OWNER_PHONE);
  const bob = await host.signIn("bob");
  await registerPhone(bob, BOB_PHONE);
  const { accounts } = await host.owner.listAccessAccounts();
  const bobAccount = accounts.find((account) => account.label === "bob");

  // A directory in the file's place makes every write fail.
  const savedFile = `${host.pushTokensFile}.saved`;
  await rename(host.pushTokensFile, savedFile);
  await mkdir(host.pushTokensFile);
  await expect(host.owner.evictAccessSessions({ accountId: bobAccount!.id })).rejects.toThrow(
    /could not be saved/,
  );
  await removeTempDir(host.pushTokensFile);
  await rename(savedFile, host.pushTokensFile);

  await expect(bob.fetchAgents()).rejects.toThrow();
  await finishAgentIn(host.dirB);
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);
}, 60_000);

test("a phone belongs to whoever signed in on it last, and only they can unregister it", async () => {
  const sharedPhone = "ExponentPushToken[shared]";
  await registerPhone(host.owner, OWNER_PHONE);
  const alice = await host.signIn("alice");
  await registerPhone(alice, sharedPhone);
  const bob = await host.signIn("bob");
  await registerPhone(bob, sharedPhone);

  // Activity on a connection renews the phone it registered. Alice's must not take this one back.
  const useAlicesConnection = () =>
    alice.sendHeartbeat({
      deviceType: "mobile",
      focusedAgentId: null,
      lastActivityAt: new Date().toISOString(),
      appVisible: false,
    });
  useAlicesConnection();
  await expect(alice.unregisterPushToken(sharedPhone)).rejects.toThrow();
  await finishAgentIn(host.dirA);
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);
  await finishAgentIn(host.dirB);
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE, sharedPhone]);

  await bob.unregisterPushToken(sharedPhone);
  useAlicesConnection();
  await alice.fetchAgents();
  await finishAgentIn(host.dirA);
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);
}, 60_000);

test("a plugin notification follows its target, and one without a target skips limited accounts", async () => {
  await registerPhone(host.owner, OWNER_PHONE);
  await registerPhone(await host.signIn("alice"), ALICE_PHONE);
  await registerPhone(await host.signIn("bob"), BOB_PHONE);
  const workspace = await host.owner.createWorkspace({
    source: { kind: "directory", path: host.dirA },
  });
  const notify = (open?: unknown) =>
    host.owner.invokePluginRpc("team", "notify", { title: "Deploy", body: "Done", open });

  await notify({ type: "workspace", workspaceId: workspace.workspace!.id });
  expect((await nextDelivery()).tokens).toEqual([ALICE_PHONE, OWNER_PHONE]);

  await notify();
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);

  await notify({ type: "screen", screenId: "dashboard" });
  expect((await nextDelivery()).tokens).toEqual([OWNER_PHONE]);
}, 60_000);
