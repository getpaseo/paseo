import AsyncStorage from "@react-native-async-storage/async-storage";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AuthAttempt, AuthSource } from "@getpaseo/protocol/authentication";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { ja } from "@/i18n/resources/ja";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { releasable } from "@/test/releasable";
import { ProviderAuthentication } from "./provider-authentication";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "srv-auth-reconnect";

const ENTRY: ProviderSnapshotEntry = {
  provider: "demo-provider",
  label: "Demo Provider",
  status: "ready",
  authentication: {
    sourceId: "demo-source",
    credentialType: "oauth",
  },
} as ProviderSnapshotEntry;

const SOURCE: AuthSource = {
  id: "demo-source",
  label: "Demo Account",
  credentialType: "oauth",
  methods: [{ id: "browser", label: "Browser" }],
  supportsRevoke: true,
  status: { status: "connected", accountLabel: "alice@example.com" },
};

const WAITING_ATTEMPT: AuthAttempt = {
  id: "attempt-1",
  sourceId: "demo-source",
  methodId: "browser",
  state: "waiting",
  deadline: "2099-01-01T00:00:00.000Z",
  prompt: { id: "code", label: "Verification code", secret: false },
  step: { message: "Enter the verification code from your browser.", actions: [] },
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let runtimeStore: HostRuntimeStore | null = null;

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  runtimeStore?.dispose();
  useSessionStore.getState().clearSession(SERVER_ID);
  root = null;
  container = null;
  runtimeStore = null;
}

afterEach(() => {
  unmount();
});

function createAuthClient(input: {
  connection: ReturnType<typeof createHostConnection>;
  source?: AuthSource;
  attempt?: AuthAttempt;
  accountId?: string;
  delaySnapshots?: boolean;
}) {
  const currentSource = input.source ?? SOURCE;
  let emitSources:
    | ((snapshot: { requestId: string; subscriptionId: string; sources: AuthSource[] }) => void)
    | null = null;
  let emitAttempt:
    | ((snapshot: { requestId: string; subscriptionId: string; attempt: AuthAttempt }) => void)
    | null = null;
  const observedAttempts: string[] = [];

  type SourcesObserver = Parameters<
    ReturnType<DaemonClient["authentication"]["observeSources"]>["subscribe"]
  >[0];
  type AttemptObserver = Parameters<
    ReturnType<DaemonClient["authentication"]["observeAttempt"]>["subscribe"]
  >[0];

  const authentication: DaemonClient["authentication"] = {
    observeSources: () => ({
      subscriptionId: "auth-sources",
      ready: input.delaySnapshots
        ? new Promise(() => {})
        : Promise.resolve({
            requestId: "auth-sources",
            subscriptionId: "auth-sources",
            sources: [currentSource],
          }),
      subscribe(observer: SourcesObserver) {
        emitSources = observer.snapshot;
        if (!input.delaySnapshots) {
          observer.snapshot({
            requestId: "auth-sources",
            subscriptionId: "auth-sources",
            sources: [currentSource],
          });
        }
        return () => {
          emitSources = null;
        };
      },
      ...releasable(),
    }),
    observeAttempt: (id: string) => {
      observedAttempts.push(id);
      const attempt = input.attempt ?? WAITING_ATTEMPT;
      return {
        subscriptionId: `attempt-${id}`,
        ready: input.delaySnapshots
          ? new Promise(() => {})
          : Promise.resolve({
              requestId: `attempt-${id}`,
              subscriptionId: `attempt-${id}`,
              attempt,
            }),
        subscribe(observer: AttemptObserver) {
          emitAttempt = observer.snapshot;
          return () => {
            emitAttempt = null;
          };
        },
        ...releasable(),
      };
    },
    start: async () => ({
      requestId: "start",
      attempt: input.attempt ?? WAITING_ATTEMPT,
    }),
    input: async () => ({
      requestId: "input",
      attempt: input.attempt ?? WAITING_ATTEMPT,
    }),
    cancel: async () => ({
      requestId: "cancel",
      attempt: { ...(input.attempt ?? WAITING_ATTEMPT), state: "cancelled", prompt: undefined },
      outcome: "cancelled",
    }),
    disconnect: async () => ({ requestId: "disconnect" }),
    revoke: async () => ({ requestId: "revoke" }),
  } as unknown as DaemonClient["authentication"];

  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    connection: input.connection,
    features: { pluginAuthentication: true },
    answers: {
      ...(input.accountId
        ? {
            getLastServerInfoMessage: () => ({
              status: "server_info" as const,
              serverId: SERVER_ID,
              hostname: "host",
              version: "0.23.0",
              features: { pluginAuthentication: true },
              currentAccount: {
                id: input.accountId!,
                label: input.accountId!,
                avatarRevision: null,
              },
            }),
          }
        : {}),
      authentication,
    },
  });

  return {
    client,
    observedAttempts,
    emitSources: (sources: AuthSource[]) =>
      emitSources?.({ requestId: "update", subscriptionId: "auth-sources", sources }),
    emitAttempt: (attempt: AuthAttempt) =>
      emitAttempt?.({ requestId: "update", subscriptionId: "attempt", attempt }),
  };
}

function mount(store: HostRuntimeStore, node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<HostRuntimeStoreProvider store={store}>{node}</HostRuntimeStoreProvider>);
  });
}

function findButton(label: string): HTMLElement {
  const buttons = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]'));
  const found = buttons.find((el) => el.textContent?.trim() === label);
  if (!found) throw new Error(`Button "${label}" not found`);
  return found;
}

async function startSignIn(attempt: AuthAttempt) {
  await AsyncStorage.clear();
  const connection = createHostConnection();
  const { client } = createAuthClient({ connection, attempt });
  const store = await connectHostRuntime({ serverId: SERVER_ID, client });
  runtimeStore = store;
  mount(store, <ProviderAuthentication serverId={SERVER_ID} entry={ENTRY} />);
  await vi.waitFor(() => {
    expect(findButton("Sign in").getAttribute("aria-disabled")).not.toBe("true");
  });
  await act(async () => {
    findButton("Sign in").click();
  });
}

describe("ProviderAuthentication reconnect lifecycle", () => {
  it("never flashes Host offline on a normal online mount", async () => {
    const connection = createHostConnection();
    const { client } = createAuthClient({ connection });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client });
    runtimeStore = store;

    const observedTexts: string[] = [];
    const observer = new MutationObserver(() => {
      observedTexts.push(document.body.textContent ?? "");
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    try {
      mount(store, <ProviderAuthentication serverId={SERVER_ID} entry={ENTRY} />);
      observedTexts.push(document.body.textContent ?? "");

      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Connected · alice@example.com");
      });

      const sawOfflineFlash = observedTexts.some((text) => text.includes("Host offline"));
      expect(sawOfflineFlash).toBe(false);
    } finally {
      observer.disconnect();
    }
  });

  it("keeps loaded account and active attempt visible across transient disconnect and clientGeneration swaps", async () => {
    const connection1 = createHostConnection();
    const first = createAuthClient({ connection: connection1 });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client: first.client });
    runtimeStore = store;

    mount(store, <ProviderAuthentication serverId={SERVER_ID} entry={ENTRY} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Connected · alice@example.com");
      expect(findButton("Sign in").getAttribute("aria-disabled")).not.toBe("true");
    });

    // Start an active sign-in attempt.
    await act(async () => {
      findButton("Sign in").click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Enter the verification code from your browser.");
    });

    // Transient disconnect keeps loaded account and active attempt mounted and disables actions.
    act(() => connection1.disconnect());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Host offline");
    });
    expect(document.body.textContent).toContain("Connected · alice@example.com");
    expect(document.body.textContent).toContain("Enter the verification code from your browser.");
    expect(findButton("Cancel sign-in").getAttribute("aria-disabled")).toBe("true");

    // Reconnect with a replacement client (bumping clientGeneration) keeps Account mounted and updates live.
    const connection2 = createHostConnection();
    const second = createAuthClient({
      connection: connection2,
      source: { ...SOURCE, status: { status: "connected", accountLabel: "alice@example.com" } },
      attempt: WAITING_ATTEMPT,
    });
    await act(async () => {
      await store.upsertDirectConnection({
        serverId: SERVER_ID,
        endpoint: "127.0.0.1:1",
        existingClient: second.client,
      });
    });

    await vi.waitFor(() => {
      expect(store.getSnapshot(SERVER_ID)?.clientGeneration).toBeGreaterThan(1);
      expect(document.body.textContent).not.toContain("Host offline");
    });
    expect(document.body.textContent).toContain("Connected · alice@example.com");
    expect(document.body.textContent).toContain("Enter the verification code from your browser.");
    expect(findButton("Cancel sign-in").getAttribute("aria-disabled")).not.toBe("true");
    expect(second.observedAttempts).toContain("attempt-1");

    act(() => {
      second.emitAttempt({ ...WAITING_ATTEMPT, state: "succeeded", prompt: undefined });
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Sign-in complete");
    });
  });

  it("resets loaded account details, active sign-in instructions, and recovery scope when the host account changes", async () => {
    const connection1 = createHostConnection();
    const alice = createAuthClient({
      connection: connection1,
      accountId: "acc-alice",
      source: { ...SOURCE, status: { status: "connected", accountLabel: "alice@example.com" } },
      attempt: WAITING_ATTEMPT,
    });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client: alice.client });
    runtimeStore = store;

    mount(store, <ProviderAuthentication serverId={SERVER_ID} entry={ENTRY} />);
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Connected · alice@example.com");
      expect(findButton("Sign in").getAttribute("aria-disabled")).not.toBe("true");
    });

    await act(async () => {
      findButton("Sign in").click();
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Enter the verification code from your browser.");
    });

    // Adopt a connected client signed in as Bob with delayed snapshots: Alice's label,
    // instructions, and recovery receipt must disappear immediately rather than bleeding into Bob.
    const connection2 = createHostConnection();
    const bob = createAuthClient({
      connection: connection2,
      accountId: "acc-bob",
      delaySnapshots: true,
      source: { ...SOURCE, status: { status: "connected", accountLabel: "bob@example.com" } },
    });
    await act(async () => {
      await store.upsertDirectConnection({
        serverId: SERVER_ID,
        endpoint: "127.0.0.1:1",
        existingClient: bob.client,
      });
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("alice@example.com");
      expect(document.body.textContent).not.toContain(
        "Enter the verification code from your browser.",
      );
    });
    expect(bob.observedAttempts).toEqual([]);

    // Once Bob's sources arrive, Bob's account shows cleanly.
    act(() => {
      bob.emitSources([
        { ...SOURCE, status: { status: "connected", accountLabel: "bob@example.com" } },
      ]);
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Connected · bob@example.com");
    });
  });

  it("renders the actions it knows from a sign-in step and ignores the rest", async () => {
    const attempt: AuthAttempt = {
      ...WAITING_ATTEMPT,
      state: "awaiting_approval",
      prompt: undefined,
      step: {
        message: "Approve this sign-in.",
        actions: [
          { type: "future_action", foo: 1 },
          { type: "show_code", code: "ABCD-1234", instruction: "Enter this code" },
        ],
      },
    };
    await startSignIn(attempt);

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("ABCD-1234");
    });
    expect(document.body.textContent).toContain("Signing in...");
    expect(document.body.textContent).not.toContain("Update Paseo");
  });

  it("says to update when it can act on nothing in a sign-in step", async () => {
    const attempt: AuthAttempt = {
      ...WAITING_ATTEMPT,
      prompt: undefined,
      step: { message: "Approve this sign-in.", actions: [{ type: "future_action" }] },
    };
    await startSignIn(attempt);

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Update Paseo to continue this sign-in");
    });
    expect(document.body.textContent).toContain("Approve this sign-in.");
    expect(findButton("Cancel sign-in")).toBeDefined();
  });

  it("localizes provider account controls, disconnect/revoke confirmations, and update notice", async () => {
    const previousLanguage = i18n.language;
    const originalConfirm = globalThis.confirm;
    const confirmPrompts: string[] = [];
    globalThis.confirm = (message?: string) => {
      confirmPrompts.push(message ?? "");
      return false;
    };

    try {
      await i18n.changeLanguage("ja");
      await AsyncStorage.clear();

      const connection = createHostConnection();
      const attempt: AuthAttempt = {
        ...WAITING_ATTEMPT,
        prompt: undefined,
        step: { message: "Approve this sign-in.", actions: [{ type: "future_action" }] },
      };
      const { client } = createAuthClient({ connection, attempt });
      const store = await connectHostRuntime({ serverId: SERVER_ID, client });
      runtimeStore = store;

      mount(store, <ProviderAuthentication serverId={SERVER_ID} entry={ENTRY} />);

      const jaAuth = ja.settings.providers.authentication;
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(
          jaAuth.connectedAccount.replace("{{account}}", "alice@example.com"),
        );
        expect(findButton(jaAuth.disconnect).getAttribute("aria-disabled")).not.toBe("true");
      });

      await act(async () => {
        findButton(jaAuth.disconnect).click();
      });
      await vi.waitFor(() => {
        expect(confirmPrompts).toHaveLength(1);
      });
      expect(confirmPrompts[0]).toBe(`${jaAuth.disconnectTitle}\n\n${jaAuth.disconnectMessage}`);

      await act(async () => {
        findButton(jaAuth.revoke).click();
      });
      await vi.waitFor(() => {
        expect(confirmPrompts).toHaveLength(2);
      });
      expect(confirmPrompts[1]).toBe(`${jaAuth.revokeTitle}\n\n${jaAuth.revokeMessage}`);

      await act(async () => {
        findButton(jaAuth.signIn).click();
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain(jaAuth.updateApp);
      });
      expect(findButton(jaAuth.cancelSignIn)).toBeDefined();
    } finally {
      unmount();
      globalThis.confirm = originalConfirm;
      await i18n.changeLanguage(previousLanguage);
    }
  });
});
