import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { expect, it } from "vitest";
import { createPluginTerminalsSource, type TerminalHostsSource } from "./terminals";

function createTerminalClient(name: string) {
  let releases = 0;
  let active = 0;
  let listener: {
    snapshot: (payload: unknown) => void;
    update: (message: SessionOutboundMessage) => void;
  } | null = null;

  const client = {
    observeTerminals() {
      active += 1;
      let released = false;
      return {
        subscriptionId: `term-${name}`,
        ready: Promise.resolve({ subscriptionId: `term-${name}`, terminals: [] }),
        subscribe(observer: NonNullable<typeof listener>) {
          listener = observer;
          observer.snapshot({
            terminals: [
              {
                id: `t-${name}`,
                workspaceId: "ws-1",
                name: `Terminal ${name}`,
                title: `Terminal ${name}`,
                createdAt: "2026-01-01T00:00:00.000Z",
                isScript: false,
              },
            ],
          });
          return () => {
            if (listener === observer) listener = null;
          };
        },
        async release() {
          if (released) return;
          released = true;
          releases += 1;
          active -= 1;
        },
      };
    },
  } as unknown as DaemonClient;

  return {
    client,
    releases: () => releases,
    active: () => active,
  };
}

it("releases C1 and re-observes C2 cleanly across C1 -> null -> C2 and C1 -> C2 swaps without leaking", () => {
  const c1 = createTerminalClient("c1");
  const c2 = createTerminalClient("c2");
  const c3 = createTerminalClient("c3");
  let activeHosts: Array<{ serverId: string; client: DaemonClient; epoch: number }> = [
    { serverId: "host-a", client: c1.client, epoch: 1 },
  ];
  const listeners = new Set<() => void>();
  const hostsSource: TerminalHostsSource = {
    getSnapshot: () => activeHosts,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const emit = () => {
    for (const listener of listeners) listener();
  };

  const source = createPluginTerminalsSource(hostsSource);
  const stop = source.subscribe(() => {});

  expect(c1.active()).toBe(1);
  expect(source.getSnapshot().map((t) => t.title)).toEqual(["Terminal c1"]);

  // Failover step 1: C1 -> null releases C1 cleanly.
  activeHosts = [];
  emit();
  expect(c1.active()).toBe(0);
  expect(c1.releases()).toBe(1);
  expect(source.getSnapshot()).toEqual([]);

  // Failover step 2: null -> C2 observes C2.
  activeHosts = [{ serverId: "host-a", client: c2.client, epoch: 2 }];
  emit();
  expect(c2.active()).toBe(1);
  expect(source.getSnapshot().map((t) => t.title)).toEqual(["Terminal c2"]);

  // Make-before-break C2 -> C3 releases C2 and observes C3.
  activeHosts = [{ serverId: "host-a", client: c3.client, epoch: 3 }];
  emit();
  expect(c2.active()).toBe(0);
  expect(c2.releases()).toBe(1);
  expect(c3.active()).toBe(1);
  expect(source.getSnapshot().map((t) => t.title)).toEqual(["Terminal c3"]);

  stop();
  expect(c3.active()).toBe(0);
  expect(c3.releases()).toBe(1);
});
