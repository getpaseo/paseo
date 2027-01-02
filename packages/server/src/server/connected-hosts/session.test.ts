import { expect, test } from "vitest";
import type { DaemonPermission, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { ConnectedHostSession, type ConnectedHosts } from "./index.js";
import { SessionDelivery } from "../session/owned-subscriptions/index.js";

const unexpected = (): never => {
  throw new Error("Unexpected host operation");
};

function hostsWith(
  openRoute: ConnectedHosts["openRoute"],
): Pick<ConnectedHosts, "list" | "observe" | "add" | "update" | "remove" | "openRoute"> {
  return {
    list: unexpected,
    observe: unexpected,
    add: unexpected,
    update: unexpected,
    remove: unexpected,
    openRoute,
  };
}

// The upstream host and final writer are independently controlled transport peers.
test.each(["text", "binary"] as const)(
  "routed %s completion waits for the final writer",
  async (kind) => {
    const source = {};
    const writing = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    const write = () => {
      writing.resolve();
      return drain.promise;
    };
    const delivery = new SessionDelivery((_source, message) => {
      if (message.type === "hosts.route.frame") return write();
    }, write);
    delivery.attach(source, true);
    let receive!: Parameters<ConnectedHosts["openRoute"]>[0]["frame"];
    const session = new ConnectedHostSession(
      hostsWith(async (input) => {
        receive = input.frame;
        return { send: () => {}, close: () => {} };
      }),
      delivery,
      { sourceId: "owner", manageSources: false },
      () => [],
      () => {},
      () => false,
      "origin",
      () => 0,
    );
    const request = {
      type: "hosts.route.open.request" as const,
      requestId: "open",
      serverId: "remote",
      scopeId: "scope",
    };
    await delivery.request(source, request, () => session.dispatch(request)!);
    let completed = false;
    const forwarded = Promise.resolve(
      receive(kind === "text" ? "payload" : new Uint8Array([1, 2])),
    ).then(() => {
      completed = true;
      return undefined;
    });
    try {
      await writing.promise;
      expect(completed).toBe(false);
      drain.resolve();
      await forwarded;
      expect(completed).toBe(true);
    } finally {
      drain.resolve();
      await forwarded;
      await delivery.close();
    }
  },
);

test("openRoute receives the caller's permissions", async () => {
  const source = {};
  const messages: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    messages.push(message);
  });
  delivery.attach(source, true);
  const permissions: DaemonPermission[] = ["hub.execute", "workspace.read"];
  let received: Parameters<ConnectedHosts["openRoute"]>[0] | undefined;
  const session = new ConnectedHostSession(
    hostsWith(async (input) => {
      received = input;
      return { send: () => {}, close: () => {} };
    }),
    delivery,
    { sourceId: "owner", manageSources: false },
    () => permissions,
    (message) => messages.push(message),
    () => false,
    "origin",
    () => 0,
  );
  const request = {
    type: "hosts.route.open.request" as const,
    requestId: "open",
    serverId: "remote",
    scopeId: "scope",
  };
  try {
    await delivery.request(source, request, () => session.dispatch(request)!);
    expect(received?.permissions).toEqual(["hub.execute", "workspace.read"]);
    expect(messages.some((message) => message.type === "hosts.route.open.response")).toBe(true);
  } finally {
    await delivery.close();
  }
});

test("routed sessions reject hosts.route.open.request without contacting the remote host", async () => {
  const source = {};
  const messages: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    messages.push(message);
  });
  delivery.attach(source, true);
  let remoteCalls = 0;
  const session = new ConnectedHostSession(
    hostsWith(async () => {
      remoteCalls += 1;
      return { send: () => {}, close: () => {} };
    }),
    delivery,
    { sourceId: "owner", manageSources: false },
    () => ["hub.execute", "workspace.read"],
    (message) => messages.push(message),
    () => true,
    "origin",
    () => 0,
  );
  const request = {
    type: "hosts.route.open.request" as const,
    requestId: "open",
    serverId: "remote",
    scopeId: "scope",
  };
  try {
    await delivery.request(source, request, () => session.dispatch(request)!);
    expect(remoteCalls).toBe(0);
    expect(messages).toEqual([
      {
        type: "rpc_error",
        payload: {
          requestId: "open",
          requestType: "hosts.route.open.request",
          code: "unsupported_capability",
          error:
            "Connected hosts support one hop. Connect to the managing daemon to select a host.",
        },
      },
    ]);
  } finally {
    await delivery.close();
  }
});

test("routed sessions reject hosts.route.frame.request with unsupported_capability", async () => {
  const source = {};
  const messages: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    messages.push(message);
  });
  delivery.attach(source, true);
  let routed = false;
  let remoteCalls = 0;
  const remoteFrames: string[] = [];
  const session = new ConnectedHostSession(
    hostsWith(async () => {
      remoteCalls += 1;
      return {
        send: (data) => {
          if (typeof data === "string") remoteFrames.push(data);
        },
        close: () => {},
      };
    }),
    delivery,
    { sourceId: "owner", manageSources: false },
    () => ["hub.execute", "workspace.read"],
    (message) => messages.push(message),
    () => routed,
    "origin",
    () => 0,
  );
  const open = {
    type: "hosts.route.open.request" as const,
    requestId: "open",
    serverId: "remote",
    scopeId: "scope",
  };
  try {
    await delivery.request(source, open, () => session.dispatch(open)!);
    const opened = messages.find((message) => message.type === "hosts.route.open.response");
    if (opened?.type !== "hosts.route.open.response") throw new Error("Missing opened route");
    routed = true;
    const frame = {
      type: "hosts.route.frame.request" as const,
      routeId: opened.payload.routeId,
      data: "payload",
      binary: false as const,
    };
    await delivery.request(source, frame, () => session.dispatch(frame)!);
    expect(remoteCalls).toBe(1);
    expect(remoteFrames).toEqual([]);
    expect(messages).toContainEqual({
      type: "hosts.route.closed",
      payload: {
        subscriptionId: opened.payload.routeId,
        code: "unsupported_capability",
        message:
          "Connected hosts support one hop. Connect to the managing daemon to select a host.",
      },
    });
  } finally {
    await delivery.close();
  }
});
