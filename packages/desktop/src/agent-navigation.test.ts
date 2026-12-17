import { describe, expect, it } from "vitest";
import {
  InternalNavigationInbox,
  PendingNavigationQueue,
  parseInternalLinkFromArgv,
} from "./agent-navigation.js";

describe("desktop internal navigation", () => {
  it("finds navigable paseo:// links among Electron launch arguments", () => {
    expect(
      parseInternalLinkFromArgv([
        "/Applications/Paseo.app/Contents/MacOS/Paseo",
        "--no-sandbox",
        "paseo://h/server-1/agent/agent-2",
      ]),
    ).toEqual({ kind: "agent", serverId: "server-1", agentId: "agent-2" });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://h/server-1/workspace/ws-3"])).toEqual({
      kind: "workspace",
      serverId: "server-1",
      workspaceId: "ws-3",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://settings/general"])).toEqual({
      kind: "route",
      route: "/settings/general",
    });

    expect(parseInternalLinkFromArgv(["paseo", "paseo://pair#offer=secret"])).toBeNull();
  });

  it("holds navigation until the existing renderer is ready", () => {
    const inbox = new InternalNavigationInbox();
    const target = { kind: "agent" as const, serverId: "server-1", agentId: "agent-2" };

    expect(inbox.deliverOrQueue(7, target)).toBeNull();
    expect(inbox.windowReady(7)).toEqual(target);
    expect(inbox.deliverOrQueue(7, target)).toEqual(target);
  });

  it("returns only the newest navigation queued during startup", () => {
    const inbox = new InternalNavigationInbox();

    inbox.deliverOrQueue(7, { kind: "agent", serverId: "server-1", agentId: "agent-1" });
    inbox.deliverOrQueue(7, { kind: "route", route: "/sessions" });

    expect(inbox.windowReady(7)).toEqual({ kind: "route", route: "/sessions" });
    expect(inbox.windowReady(7)).toBeNull();
  });

  it("drops queued navigation and readiness for a closed window", () => {
    const inbox = new InternalNavigationInbox();

    inbox.deliverOrQueue(7, { kind: "route", route: "/sessions" });
    inbox.removeWindow(7);
    expect(inbox.windowReady(7)).toBeNull();

    inbox.windowReady(8);
    inbox.removeWindow(8);
    expect(inbox.deliverOrQueue(8, { kind: "route", route: "/settings" })).toBeNull();
  });
});

describe("pending internal navigation queue", () => {
  it("delivers targets queued before bootstrap in FIFO order", async () => {
    const delivered: string[] = [];
    const queue = new PendingNavigationQueue<string>(
      async (target) => {
        delivered.push(target);
      },
      () => {},
    );

    queue.enqueue("first");
    queue.enqueue("second");
    queue.enqueue("third");

    expect(queue.hasPending()).toBe(true);
    expect(delivered).toEqual([]);

    await queue.start();

    expect(delivered).toEqual(["first", "second", "third"]);
    expect(queue.hasPending()).toBe(false);
  });

  it("routes targets enqueued after bootstrap in order without loss or duplication", async () => {
    const delivered: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const queue = new PendingNavigationQueue<string>(
      async (target) => {
        if (target === "first") await firstGate;
        delivered.push(target);
      },
      () => {},
    );

    queue.enqueue("first");
    queue.enqueue("second");
    const drain = queue.start();
    // A new link arrives after bootstrap starts draining but before it finishes.
    queue.enqueue("third");
    releaseFirst();
    await drain;
    await queue.start();

    expect(delivered).toEqual(["first", "second", "third"]);

    // Post-bootstrap targets route directly through the already-started queue.
    queue.enqueue("fourth");
    await queue.start();

    expect(delivered).toEqual(["first", "second", "third", "fourth"]);
  });

  it("is idempotent on repeated start and continues after a delivery error", async () => {
    const delivered: string[] = [];
    const errors: string[] = [];
    const queue = new PendingNavigationQueue<string>(
      async (target) => {
        if (target === "second") throw new Error("boom");
        delivered.push(target);
      },
      (error, target) => errors.push(`${target}:${(error as Error).message}`),
    );

    queue.enqueue("first");
    queue.enqueue("second");
    queue.enqueue("third");

    await Promise.all([queue.start(), queue.start()]);

    expect(delivered).toEqual(["first", "third"]);
    expect(errors).toEqual(["second:boom"]);
  });

  it("continues delivering when the error reporter throws", async () => {
    const delivered: string[] = [];
    const queue = new PendingNavigationQueue<string>(
      async (target) => {
        if (target === "first") throw new Error("boom");
        delivered.push(target);
      },
      () => {
        throw new Error("reporter failed");
      },
    );

    queue.enqueue("first");
    queue.enqueue("second");
    await queue.start();

    queue.enqueue("third");
    await queue.start();

    expect(delivered).toEqual(["second", "third"]);
  });
});
