import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PluginAccessAdmitDecision, PluginAccessAdmitRequest } from "@getpaseo/plugin/server";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import pino from "pino";
import { beforeEach, describe, expect, test } from "vitest";
import type { AccessService } from "../access/index.js";
import type { ClientPresenceState } from "../agent-attention-policy.js";
import { hashDaemonPassword } from "../auth.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { combineAdmissionDecisions } from "../plugins/access-policy.js";
import { createPushNotifications, type PushNotifications } from "../push/index.js";
import { createSessionScopeResolver } from "../session/session-scope-guard.js";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestServerAuth, createTestServerResources } from "../test-utils/session-stubs.js";
import { Notifications, type NotificationClient, type PushLogin } from "./index.js";

const EVERY_NOTIFICATION: NotificationPreferences = {
  ...DEFAULT_NOTIFICATION_PREFERENCES,
  events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events, agentFinished: true },
};
const OWNER_CALLER = { accountId: "owner", permissions: OWNER_PERMISSIONS };
const WORKSPACES = [
  { id: "workspace-a", projectId: "project-a", cwd: "/work/a", createdAt: "2026-01-01" },
  { id: "workspace-b", projectId: "project-b", cwd: "/work/b", createdAt: "2026-01-01" },
];
const AGENTS: Record<string, { workspaceId: string; cwd: string }> = {
  "agent-a": { workspaceId: "workspace-a", cwd: "/work/a" },
  "agent-b": { workspaceId: "workspace-b", cwd: "/work/b" },
};

type AdmitHook = (
  request: PluginAccessAdmitRequest,
) => PluginAccessAdmitDecision | Promise<PluginAccessAdmitDecision>;

let home: string;
let database: ReturnType<typeof createTestServerResources>["database"];
let passwordHash: string | undefined;
let passwordStore: DaemonPasswordStore;
let access: AccessService;
let push: PushNotifications;
let notifications: Notifications;
let pushedTo: string[];
let admitHook: AdmitHook | null;
let hasAuthenticator: boolean;

/** Starts the daemon's side of notifications on what is stored: the database and the tokens. */
function start(): void {
  passwordStore = new DaemonPasswordStore({
    initialHash: passwordHash,
    persistHash: async (hash) => {
      passwordHash = hash ?? undefined;
    },
    hashPassword: async (password) => hashDaemonPassword(password),
  });
  access = createTestServerAuth({ database, passwordStore, paseoHome: home }).accessService;
  push = createPushNotifications({
    logger: pino({ level: "silent" }),
    filePath: path.join(home, "push-tokens.json"),
    deliver: async (tokens) => {
      pushedTo.push(...tokens);
    },
  });
  notifications = new Notifications({
    logger: pino({ level: "silent" }),
    push,
    access,
    getAccessPlugins: () => ({
      needsAdmissionCheck: () => admitHook !== null,
      checkAccessAdmitBefore: async (request) =>
        combineAdmissionDecisions(
          {
            permissions: request.permissions,
            scope: request.scope,
            expiresAt: request.expiresAt === undefined ? undefined : Date.parse(request.expiresAt),
          },
          [await admitHook!(request)],
        ),
      areAuthenticatorsInstalled: async () => hasAuthenticator,
    }),
    createScopeResolver: (authorization) =>
      createSessionScopeResolver({
        authorization,
        isAttachmentFile: () => false,
        listProjects: async () => [],
        listWorkspaces: async () => WORKSPACES,
        peekWorkspacesAtSync: () => [],
        getAgent: async (agentId) => AGENTS[agentId],
        getAgentSync: (agentId) => AGENTS[agentId],
        getAgentsByHandle: async () => [],
        listActiveWorkspaceIdsForProject: async () => [],
        getTerminal: () => undefined,
        getScheduleTarget: async () => undefined,
      }),
  });
}

function collaborator(name: string): string {
  return access.upsertExternalAccount(OWNER_CALLER, {
    provider: "test",
    subject: name,
    label: name,
    permissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
  }).account.id;
}

function loginOf(login: Partial<PushLogin> = {}): PushLogin {
  return {
    accountId: "owner",
    sessionId: "session-1",
    parentSessionId: null,
    credentialId: null,
    authMethod: "unprotected",
    route: "direct",
    transport: "direct",
    permissionCeiling: null,
    scope: null,
    sessionExpiresAt: null,
    sessionMetadata: null,
    passwordEpoch: null,
    ...login,
  };
}

function registrarOf(login: Partial<PushLogin>, canManageAccess = false) {
  return notifications.registrarFor({
    getLogin: () => loginOf(login),
    canManageAccess: () => canManageAccess,
  });
}

function registerPhone(token: string, login: Partial<PushLogin> = {}): void {
  registrarOf(login).register(token, EVERY_NOTIFICATION);
}

/** What a daemon that did not record who registered a token left behind. */
function storeUnboundPhone(token: string): void {
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  writeFileSync(
    path.join(home, "push-tokens.json"),
    JSON.stringify({ subscriptions: [{ token, expiresAt, preferences: EVERY_NOTIFICATION }] }),
  );
}

let finishes = 0;

/** Finishes an agent and returns the phones that were told. */
async function finish(
  agentId: string,
  options: { clients?: NotificationClient[]; at?: number } = {},
): Promise<string[]> {
  pushedTo = [];
  finishes += 1;
  const outcome = await notifications.notify({
    event: {
      type: "agent_attention_required",
      payload: {
        agentId,
        reason: "finished",
        timestamp: new Date().toISOString(),
        shouldNotify: false,
        notification: {
          title: "Agent finished",
          body: "Done",
          data: { serverId: "srv-test", agentId, reason: "finished" },
        },
      },
    },
    clients: options.clients ?? [],
    unreadSinceMs: options.at ?? finishes,
  });
  await outcome.pushed;
  return [...pushedTo].sort();
}

function clientOf(accountId: string, presence: Partial<ClientPresenceState>) {
  const heard: boolean[] = [];
  return {
    heard,
    accountId,
    wantsNotification: true,
    presence: {
      appVisible: true,
      focusedAgentId: null,
      focusedTerminalId: null,
      lastActivityAtMs: Date.now(),
      ...presence,
    },
    deliver: (shouldNotify: boolean) => {
      heard.push(shouldNotify);
    },
  };
}

beforeEach(() => {
  home = createTempDirSync("paseo-notifications-");
  database = createTestServerResources().database;
  passwordHash = undefined;
  admitHook = null;
  hasAuthenticator = false;
  pushedTo = [];
  start();
});

describe("a host without sign-in", () => {
  test("pushes to every phone that connected", async () => {
    registerPhone("phone-1", { sessionId: "session-1" });
    registerPhone("phone-2", { sessionId: "session-2", route: "relay", transport: "relay" });

    expect(await finish("agent-a")).toEqual(["phone-1", "phone-2"]);
  });

  test("keeps pushing to phones registered before the daemon recorded logins", async () => {
    storeUnboundPhone("old-phone");
    start();

    expect(await finish("agent-a")).toEqual(["old-phone"]);
  });

  test.each<[string, () => unknown]>([
    ["a password is set", () => passwordStore.setPassword({ password: "secret", sourceKey: "t" })],
    ["sign-in is required", () => access.setPolicy(localOwner(), { mode: "protected" })],
    [
      "the relay requires sign-in",
      () => access.setPolicy(localOwner(), { relayRequiresAuth: true }),
    ],
    ["someone else has an account", () => collaborator("alice")],
    ["a plugin signs people in", () => (hasAuthenticator = true)],
    ["a plugin decides who gets in", () => (admitHook = () => ({ type: "allow" }))],
  ])("stops pushing to those phones when %s", async (_name, protect) => {
    storeUnboundPhone("old-phone");
    start();
    await protect();

    expect(await finish("agent-a")).toEqual([]);

    // Connecting again tells the daemon whose phone it is.
    registerPhone("old-phone", { authMethod: "local_credential", route: "local" });
    expect(await finish("agent-a")).toEqual(["old-phone"]);
  });

  test("stops pushing to a phone that never signed in once sign-in is required on its route", async () => {
    registerPhone("lan-phone", { sessionId: "lan" });
    registerPhone("relay-phone", { sessionId: "relay", route: "relay", transport: "relay" });

    access.setPolicy(localOwner(), { relayRequiresAuth: true });
    expect(await finish("agent-a")).toEqual(["lan-phone"]);
    access.setPolicy(localOwner(), { mode: "protected" });
    expect(await finish("agent-a")).toEqual([]);
  });
});

function localOwner() {
  return { ...OWNER_CALLER, transport: "local_ipc" as const };
}

describe("a host with a password", () => {
  const byPassword = (): Partial<PushLogin> => ({
    authMethod: "password",
    passwordEpoch: passwordStore.getEpoch(),
  });

  beforeEach(() => {
    passwordHash = hashDaemonPassword("first");
    start();
  });

  test("keeps pushing across a restart, until the password changes", async () => {
    registerPhone("phone", byPassword());
    start();
    expect(await finish("agent-a")).toEqual(["phone"]);

    await passwordStore.setPassword({
      password: "second",
      isLocalCredential: true,
      sourceKey: "t",
    });
    expect(await finish("agent-a")).toEqual([]);
  });

  test("a password changed while the daemon was stopped ends the old logins", async () => {
    registerPhone("phone", byPassword());
    registerPhone("signed-in-on-host", { authMethod: "local_credential", route: "local" });
    passwordHash = hashDaemonPassword("second");
    start();

    expect(await finish("agent-a")).toEqual(["signed-in-on-host"]);
  });

  test("forgets lapsed logins, except those of the person who changed the password", async () => {
    registerPhone("mine", { ...byPassword(), sessionId: "mine" });
    registerPhone("theirs", { ...byPassword(), sessionId: "theirs" });

    await passwordStore.setPassword({
      password: "second",
      isLocalCredential: true,
      sourceKey: "t",
    });
    notifications.rebindSession(loginOf({ ...byPassword(), sessionId: "mine" }));
    notifications.revokeLapsed({ exceptSessionId: "mine" });

    expect(push.registrations().map(({ token }) => token)).toEqual(["mine"]);
    expect(await finish("agent-a")).toEqual(["mine"]);
  });
});

describe("a shared host", () => {
  let alice: Partial<PushLogin>;
  let bob: Partial<PushLogin>;

  beforeEach(() => {
    alice = {
      accountId: collaborator("alice"),
      sessionId: "alice-session",
      authMethod: "plugin",
      scope: { pathPrefixes: ["/work/a"] },
    };
    bob = {
      accountId: collaborator("bob"),
      sessionId: "bob-session",
      authMethod: "plugin",
      scope: { workspaceIds: ["workspace-b"] },
    };
    registerPhone("owner-phone", { authMethod: "local_credential", route: "local" });
    registerPhone("alice-phone", alice);
    registerPhone("bob-phone", bob);
  });

  test("tells only the people who can open the agent's workspace", async () => {
    expect(await finish("agent-a")).toEqual(["alice-phone", "owner-phone"]);
    expect(await finish("agent-b")).toEqual(["bob-phone", "owner-phone"]);
  });

  test("tells nobody who may no longer read workspaces", async () => {
    registerPhone("bob-phone", { ...bob, permissionCeiling: ["daemon.read"] });
    access.updateAccount(OWNER_CALLER, {
      accountId: alice.accountId!,
      permissions: ["daemon.read"],
    });

    expect(await finish("agent-a")).toEqual(["owner-phone"]);
    expect(await finish("agent-b")).toEqual(["owner-phone"]);
  });

  test("follows a change to a session's scope after its phone went offline", async () => {
    notifications.setSessionScope("bob-session", { workspaceIds: ["workspace-a"] });

    expect(await finish("agent-b")).toEqual(["owner-phone"]);
    expect(await finish("agent-a")).toEqual(["alice-phone", "bob-phone", "owner-phone"]);
  });

  test("a session that acts for another keeps its own limits when the other changes", async () => {
    const owner = loginOf({
      sessionId: "owner-session",
      authMethod: "local_credential",
      route: "local",
    });
    registerPhone("limited-phone", {
      ...owner,
      sessionId: "limited-session",
      parentSessionId: owner.sessionId,
      scope: { workspaceIds: ["workspace-a"] },
    });

    notifications.rebindSession(owner);
    expect(await finish("agent-b")).not.toContain("limited-phone");
    expect(await finish("agent-a")).toContain("limited-phone");

    notifications.setSessionScope(owner.sessionId, null);
    expect(await finish("agent-b")).not.toContain("limited-phone");
    notifications.setSessionScope("limited-session", null);
    expect(await finish("agent-b")).not.toContain("limited-phone");
    expect(await finish("agent-a")).toContain("limited-phone");

    notifications.rebindSession({ ...owner, scope: { workspaceIds: ["workspace-b"] } });
    expect(await finish("agent-a")).not.toContain("limited-phone");
    expect(await finish("agent-b")).not.toContain("limited-phone");
  });

  test("a scope that changes while a push is being authorized stops that push, not the next one", async () => {
    admitHook = async () => {
      notifications.setSessionScope("bob-session", { workspaceIds: ["workspace-a"] });
      return { type: "allow" };
    };

    expect(await finish("agent-b", { at: 1 })).toEqual(["owner-phone"]);

    admitHook = null;
    notifications.setSessionScope("bob-session", { workspaceIds: ["workspace-b"] });
    expect(await finish("agent-b", { at: 1 })).toEqual(["bob-phone"]);
  });

  test("stops at a revoked account, an evicted session, and an expired login", async () => {
    registerPhone("bob-plugin-phone", {
      ...bob,
      sessionId: "plugin-session",
      parentSessionId: "bob-session",
    });
    registerPhone("bob-expired-phone", {
      ...bob,
      sessionId: "expired-session",
      sessionExpiresAt: new Date(Date.now() - 1).toISOString(),
    });
    expect(await finish("agent-b")).toEqual(["bob-phone", "bob-plugin-phone", "owner-phone"]);

    expect(notifications.accountsOfSession("bob-session")).toEqual([bob.accountId]);
    notifications.revokeSession("bob-session");
    expect(await finish("agent-b")).toEqual(["owner-phone"]);

    await access.revokeAccount(OWNER_CALLER, alice.accountId!);
    expect(await finish("agent-a")).toEqual(["owner-phone"]);
    notifications.revokeAccount(alice.accountId!);
    expect(push.registrations().some(({ token }) => token === "alice-phone")).toBe(false);
  });

  test("stops at a device that was signed out", async () => {
    const credential = access.setPolicy(
      {
        ...OWNER_CALLER,
        provenDevice: {
          alg: "ed25519",
          publicKeyB64: Buffer.alloc(32, 7).toString("base64"),
          label: "Phone",
          clientType: "mobile",
        },
      },
      { mode: "protected" },
    ).enrolledCredential!;
    registerPhone("device-phone", { authMethod: "device_key", credentialId: credential.id });
    expect(await finish("agent-a")).toContain("device-phone");

    access.revokeCredential(OWNER_CALLER, credential.id);
    expect(await finish("agent-a")).not.toContain("device-phone");
    notifications.revokeCredential(credential.id);
    expect(push.registrations().some(({ token }) => token === "device-phone")).toBe(false);
  });

  test("someone watching the agent silences only their own notifications", async () => {
    const watching = clientOf(bob.accountId!, { focusedAgentId: "agent-b" });
    expect(await finish("agent-b", { clients: [watching] })).toEqual(["owner-phone"]);
    expect(watching.heard).toEqual([false]);

    const present = clientOf("owner", {});
    expect(await finish("agent-b", { clients: [watching, present] })).toEqual([]);
    expect(present.heard).toEqual([true]);
  });

  test("says a notification was suppressed only when nobody was told", async () => {
    const watching = clientOf(bob.accountId!, { focusedAgentId: "agent-b" });
    const notifyWatcher = async () => {
      const { suppressedByFocus } = await notifications.notify({
        event: {
          type: "plugin.notification",
          payload: {
            serverId: "srv-test",
            pluginId: "ci",
            notificationId: "n-1",
            title: "Deploy",
            body: "Done",
            open: { type: "agent", agentId: "agent-b" },
            shouldNotify: false,
          },
        },
        clients: [watching],
      });
      return suppressedByFocus;
    };

    expect(await notifyWatcher()).toBe(false);
    // Alice cannot open the agent, so her phone does not count as telling someone.
    push.revokeWhere((auth) => auth?.accountId === "owner");
    expect(await notifyWatcher()).toBe(true);
  });

  test("a phone keeps the last login that registered it", () => {
    const ownerOf = (token: string) =>
      push.registrations().find((registration) => registration.token === token)?.auth?.accountId;
    registerPhone("alice-phone", bob);
    registrarOf(alice).renew("alice-phone");
    expect(ownerOf("alice-phone")).toBe(bob.accountId);

    expect(() => registrarOf(alice).revoke("alice-phone")).toThrow(
      expect.objectContaining({ code: "permission_denied" }),
    );
    expect(ownerOf("alice-phone")).toBe(bob.accountId);
    registrarOf(alice, true).revoke("alice-phone");
    expect(ownerOf("alice-phone")).toBeUndefined();

    registrarOf(bob).revoke("bob-phone");
    expect(ownerOf("bob-phone")).toBeUndefined();
  });

  test("a phone registered before the daemon recorded logins is the owner's to remove", () => {
    storeUnboundPhone("old-phone");
    start();

    expect(() => registrarOf(alice).revoke("old-phone")).toThrow(
      expect.objectContaining({ code: "permission_denied" }),
    );
    expect(push.registrations().map(({ token }) => token)).toEqual(["old-phone"]);
    registrarOf({}).revoke("old-phone");
    expect(push.registrations()).toEqual([]);

    // It is gone, which is all that anybody could ask for.
    expect(() => registrarOf(alice).revoke("old-phone")).not.toThrow();
  });

  test("activity renews only the login the phone is registered with now", () => {
    const loginBehind = (token: string) =>
      push.registrations().find((registration) => registration.token === token)?.auth?.sessionId;
    registerPhone("alice-phone", bob);
    registrarOf(bob).revoke("alice-phone");
    registrarOf(alice).renew("alice-phone");
    expect(loginBehind("alice-phone")).toBeUndefined();

    // The same person's older session may reach more than the one that registered last.
    registerPhone("bob-phone", { ...bob, sessionId: "bob-new-session" });
    registrarOf({ ...bob, scope: null }).renew("bob-phone");
    expect(loginBehind("bob-phone")).toBe("bob-new-session");
  });

  test("a manager hears when an eviction or a new scope could not be saved", async () => {
    // A directory in the place of the file cannot be written.
    const tokenFile = path.join(home, "push-tokens.json");
    renameSync(tokenFile, `${tokenFile}.old`);
    mkdirSync(tokenFile);

    expect(() =>
      notifications.setSessionScope("bob-session", { workspaceIds: ["workspace-a"] }),
    ).toThrow(/could not be saved/);
    expect(() => notifications.revokeSession("alice-session")).toThrow(/could not be saved/);
    expect(() => notifications.revokeAccount(bob.accountId!)).toThrow(/could not be saved/);
    // These logins are judged again before every push, so nothing depends on forgetting them.
    expect(() => notifications.revokeLapsed({})).not.toThrow();
    expect(await finish("agent-a")).toEqual(["owner-phone"]);

    removeTempDirSync(tokenFile);
    await finish("agent-a");
    start();
    expect(await finish("agent-b")).toEqual(["owner-phone"]);
  });

  test("asks an access plugin before every push, and pushes no further than it allows", async () => {
    const asked: PluginAccessAdmitRequest[] = [];
    admitHook = (request) => {
      asked.push(request);
      return { type: "allow", scope: { workspaceIds: ["workspace-b"] } };
    };

    expect(await finish("agent-a")).toEqual(["owner-phone"]);
    expect(await finish("agent-b")).toEqual(["bob-phone", "owner-phone"]);
    expect(asked).toContainEqual(
      expect.objectContaining({
        sessionId: "bob-session",
        authMethod: "plugin",
        resumed: true,
        scope: { workspaceIds: ["workspace-b"] },
      }),
    );
    // Nobody can be locked out of their own machine.
    expect(asked.map(({ authMethod }) => authMethod)).not.toContain("local_credential");
  });

  test.each<[string, AdmitHook]>([
    ["refuses the login", () => ({ type: "deny" })],
    ["withholds reading workspaces", () => ({ type: "allow", permissions: ["daemon.read"] })],
    ["ends the session", () => ({ type: "allow", expiresAt: new Date(0).toISOString() })],
    ["fails", () => Promise.reject(new Error("plugin crashed"))],
  ])("does not push when an access plugin %s", async (_name, hook) => {
    admitHook = hook;

    expect(await finish("agent-a")).toEqual(["owner-phone"]);
    expect(await finish("agent-b")).toEqual(["owner-phone"]);
  });

  test("a password changed while an access plugin decides stops the push", async () => {
    registerPhone("visitor-phone", { authMethod: "unprotected" });
    let passwordSet: Promise<unknown> | undefined;
    admitHook = async () => {
      passwordSet ??= passwordStore.setPassword({ password: "secret", sourceKey: "t" });
      await passwordSet;
      return { type: "allow" };
    };

    expect(await finish("agent-a")).toEqual(["alice-phone", "owner-phone"]);
  });
});

describe("an unread finish", () => {
  test("is announced once to each account", async () => {
    const bob = collaborator("bob");
    registerPhone("owner-phone");
    expect(await finish("agent-a", { at: 1 })).toEqual(["owner-phone"]);
    registerPhone("bob-phone", { accountId: bob, sessionId: "bob", authMethod: "plugin" });

    expect(await finish("agent-a", { at: 1 })).toEqual(["bob-phone"]);
    expect(await finish("agent-a", { at: 1 })).toEqual([]);
    expect(await finish("agent-a", { at: 2 })).toEqual(["bob-phone", "owner-phone"]);
  });

  test("is not used up by an attempt that reached nobody", async () => {
    const bob = collaborator("bob");
    const awayBob = clientOf(bob, { lastActivityAtMs: null });
    expect(await finish("agent-a", { at: 1, clients: [awayBob] })).toEqual([]);

    registerPhone("bob-phone", { accountId: bob, sessionId: "bob", authMethod: "plugin" });
    admitHook = () => Promise.reject(new Error("plugin crashed"));
    expect(await finish("agent-a", { at: 1 })).toEqual([]);

    admitHook = () => ({ type: "allow" });
    expect(await finish("agent-a", { at: 1 })).toEqual(["bob-phone"]);
    expect(await finish("agent-a", { at: 1 })).toEqual([]);
  });

  test("is announced once when it is reported again while the phones are being checked", async () => {
    registerPhone("phone");
    let allow = () => {};
    const decision = new Promise<PluginAccessAdmitDecision>((resolve) => {
      allow = () => resolve({ type: "allow" });
    });
    admitHook = () => decision;

    const reports = [finish("agent-a", { at: 1 }), finish("agent-a", { at: 1 })];
    allow();
    await Promise.all(reports);
    expect(pushedTo).toEqual(["phone"]);
  });

  test("is announced again once the agent is forgotten, by name or for a newer one", async () => {
    registerPhone("phone");
    const seenAgents = 2048;
    await finish("agent-a", { at: 1 });
    notifications.forgetAgent("agent-a");
    expect(await finish("agent-a", { at: 1 })).toEqual(["phone"]);

    for (let index = 0; index < seenAgents; index += 1) {
      await finish(`agent-${index}`, { at: 1 });
    }
    expect(await finish(`agent-${seenAgents - 1}`, { at: 1 })).toEqual([]);
    expect(await finish("agent-a", { at: 1 })).toEqual(["phone"]);
  });
});
