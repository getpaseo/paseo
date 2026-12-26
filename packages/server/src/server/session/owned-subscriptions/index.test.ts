import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { SessionDelivery } from "./index.js";

function retainedPromiseBytes(cycles: number): number {
  const fixture = fileURLToPath(new URL("./test-utils/memory-repro.ts", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", fixture, String(cycles)],
    {
      encoding: "utf8",
    },
  );
  return Number(output);
}

test("closed deliveries do not increase memory used by unrelated promises", () => {
  const control = retainedPromiseBytes(0);
  const afterChurn = retainedPromiseBytes(40);
  expect(control).toBeGreaterThan(0);
  expect(afterChurn).toBeLessThan(control * 4);
});

test("concurrent requests keep their source through asynchronous work", async () => {
  const delivery = new SessionDelivery(() => {});
  const sources = [{}, {}];
  for (const source of sources) delivery.attach(source, true);

  const requests: Promise<void>[] = [];
  for (const [index, source] of sources.entries()) {
    requests.push(
      delivery.request(source, { type: "ping", requestId: String(index) }, async () => {
        await Promise.resolve();
        expect(delivery.currentSource).toBe(source);
        expect(delivery.forSource(sources[1 - index], () => delivery.currentSource)).toBe(
          sources[1 - index],
        );
        expect(delivery.currentSource).toBe(source);
      }),
    );
  }
  await Promise.all(requests);
  await delivery.close();
});

test("an asynchronous projection keeps its source after close without delaying cleanup", async () => {
  const delivery = new SessionDelivery(() => {});
  const other = new SessionDelivery(() => {});
  const source = {};
  const otherSource = {};
  delivery.attach(source, true);
  other.attach(otherSource, true);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const projection = delivery.forSource(source, async () => {
    await paused;
    expect(delivery.currentSource).toBe(source);
    expect(other.currentSource).toBeUndefined();
  });

  await delivery.close();
  await other.request(otherSource, { type: "ping", requestId: "other" }, async () => {
    await Promise.resolve();
    expect(other.currentSource).toBe(otherSource);
    expect(delivery.currentSource).toBeUndefined();
  });
  resume();
  await projection;
  await other.close();
});

test("close finishes with a paused request and late work sees cancellation without leaking a reply", async () => {
  const sent: string[] = [];
  const delivery = new SessionDelivery((_source, message) => sent.push(message.type));
  const other = new SessionDelivery((_source, message) => sent.push(`other:${message.type}`));
  const source = {};
  const otherSource = {};
  delivery.attach(source, true);
  other.attach(otherSource, true);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let stopped = false;
  const request = delivery.request(source, { type: "ping", requestId: "pending" }, async () => {
    delivery.begin("test", undefined, () => {
      stopped = true;
    });
    await paused;
    expect(delivery.currentSource).toBe(source);
    expect(delivery.requestSignal.aborted).toBe(true);
    expect(other.currentSource).toBeUndefined();
    expect(
      delivery.reply({
        type: "pong",
        payload: { requestId: "pending", clientSentAt: 1, serverReceivedAt: 1, serverSentAt: 1 },
      }),
    ).toBe(true);
  });
  const closing = delivery.close();
  let closed = false;
  void closing.then(() => {
    closed = true;
    return undefined;
  });
  const outcome = await Promise.race([
    closing.then(() => "closed"),
    new Promise<string>((resolve) => setImmediate(() => resolve("blocked"))),
  ]);
  resume();
  await request;
  await closing;
  expect(outcome).toBe("closed");
  expect(closed).toBe(true);
  expect(stopped).toBe(true);
  expect(delivery.registrationCount).toBe(0);
  await other.request(otherSource, { type: "ping", requestId: "other" }, async () => {
    await Promise.resolve();
    expect(other.currentSource).toBe(otherSource);
    expect(delivery.currentSource).toBeUndefined();
    expect(
      other.reply({
        type: "pong",
        payload: { requestId: "other", clientSentAt: 1, serverReceivedAt: 1, serverSentAt: 1 },
      }),
    ).toBe(true);
  });
  expect(sent).toEqual(["other:pong"]);
  await other.close();
});

test("a failed in-flight request does not fail delivery teardown", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const request = delivery.request(source, { type: "ping", requestId: "failed" }, async () => {
    await paused;
    throw new Error("request canceled");
  });

  const closing = delivery.close();
  resume();
  await expect(request).rejects.toThrow("request canceled");
  await expect(closing).resolves.toBeUndefined();
});

test("failed teardown still closes the delivery and rejects late work", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  await delivery.request(source, { type: "ping", requestId: "subscribe" }, async () => {
    delivery.begin("test", undefined, () => {
      throw new Error("teardown failed");
    });
  });

  await expect(delivery.close()).rejects.toThrow("teardown failed");
  await expect(delivery.close()).rejects.toThrow("teardown failed");
  expect(delivery.registrationCount).toBe(0);
  expect(delivery.sourceRegistrationCount(source)).toBe(0);
  expect(delivery.isModern(source)).toBe(false);
  expect(() => delivery.attach({}, true)).toThrow("Session delivery is closed");
  expect(() => delivery.forSource(source, () => {})).toThrow("Session delivery is closed");
  await expect(
    delivery.request(source, { type: "ping", requestId: "late" }, async () => {}),
  ).rejects.toThrow("Session delivery is closed");
});

test("detach removes the source even when a stop rejects and allows reattaching", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  await delivery.request(source, { type: "ping", requestId: "detach" }, async () => {
    delivery.begin("test", undefined, async () => {
      throw new Error("teardown failed");
    });
  });

  await expect(delivery.detach(source)).rejects.toThrow("teardown failed");
  expect(delivery.isModern(source)).toBe(false);
  expect(delivery.registrationCount).toBe(0);
  expect(delivery.sourceRegistrationCount(source)).toBe(0);

  delivery.attach(source, true);
  expect(delivery.isModern(source)).toBe(true);
  await delivery.request(source, { type: "ping", requestId: "reattached" }, async () => {
    const subscription = delivery.begin("test", undefined, () => {});
    expect(delivery.registrationCount).toBe(1);
    await subscription.release();
  });
  await delivery.close();
});

test("a failed release forgets the owner and allows an explicit retry", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  let stops = 0;
  await delivery.request(source, { type: "ping", requestId: "retry" }, async () => {
    const subscription = delivery.begin("test", undefined, () => {
      stops += 1;
      if (stops === 1) throw new Error("teardown failed");
    });
    await expect(subscription.release()).rejects.toThrow("teardown failed");
    expect(stops).toBe(1);
    expect(delivery.registrationCount).toBe(0);
    expect(delivery.sourceRegistrationCount(source)).toBe(0);
    await expect(subscription.release()).resolves.toBeUndefined();
    expect(stops).toBe(2);
  });
  expect(delivery.registrationCount).toBe(0);
  await delivery.close();
});

test("detach releases every owned registration when one stop rejects", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  const calls: string[] = [];
  await delivery.request(source, { type: "ping", requestId: "multi" }, async () => {
    delivery.begin("subscription", undefined, async () => {
      calls.push("subscription");
      throw new Error("subscription teardown failed");
    });
    delivery.operation(
      () => true,
      async () => {
        calls.push("operation");
      },
    );
  });

  await expect(delivery.detach(source)).rejects.toThrow("subscription teardown failed");
  expect(calls).toContain("subscription");
  expect(calls).toContain("operation");
  expect(delivery.registrationCount).toBe(0);
  expect(delivery.sourceRegistrationCount(source)).toBe(0);
  expect(delivery.isModern(source)).toBe(false);
});

test("detach aggregates multiple teardown failures", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  await delivery.request(source, { type: "ping", requestId: "aggregate" }, async () => {
    delivery.begin("first", undefined, () => {
      throw new Error("first teardown failed");
    });
    delivery.begin("second", undefined, async () => {
      throw new Error("second teardown failed");
    });
  });

  const error = await delivery.detach(source).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AggregateError);
  const aggregate = error as AggregateError;
  expect(aggregate.message).toContain("first teardown failed");
  expect(aggregate.message).toContain("second teardown failed");
  expect(aggregate.errors).toHaveLength(2);
  expect(delivery.registrationCount).toBe(0);
  expect(delivery.isModern(source)).toBe(false);
});

test("owned send completion retains source proofs and reports physical failures to awaiting producers", async () => {
  const source = {};
  const failure = new Error("Physical send failed");
  const delivery = new SessionDelivery(
    async (socket, message) => {
      expect(socket).toBe(source);
      expect(delivery.permits(socket, message)).toBe(true);
      throw failure;
    },
    async (socket, frame) => {
      expect(socket).toBe(source);
      expect(delivery.permitsBinary(socket, frame)).toBe(true);
      throw failure;
    },
  );
  delivery.attach(source, true);
  await delivery.request(
    source,
    { type: "hosts.link.open.request", requestId: "open", channelId: "scope" },
    async () => {
      const owner = delivery.begin("host-link", undefined, () => {});
      await expect(
        owner.emitAndWait({
          type: "hosts.route.frame",
          payload: { subscriptionId: owner.id, data: "text", binary: false },
        }),
      ).rejects.toBe(failure);
      await expect(owner.emitBinaryAndWait(new Uint8Array([0, 255]))).rejects.toBe(failure);
      await owner.release();
      await expect(owner.emitBinaryAndWait(new Uint8Array([0]))).rejects.toThrow(
        "Subscription source is closed",
      );
    },
  );
  await delivery.close();
});

test("releaseDisallowed stops disallowed watches and blocks further emits without outbound filtering", async () => {
  const sent: string[] = [];
  const source = {};
  const delivery = new SessionDelivery((_socket, message) => {
    sent.push(message.type);
  });
  delivery.attach(source, true);
  let allowed = true;
  let stopped = 0;

  let owner!: ReturnType<SessionDelivery["begin"]>;
  await delivery.request(
    source,
    {
      type: "fs.file.subscribe.request",
      requestId: "req-1",
      subscriptionId: "sub-1",
      cwd: "/repo/a",
      path: "hello.txt",
    },
    async () => {
      owner = delivery.begin(
        "files",
        undefined,
        () => {
          stopped += 1;
        },
        "file:sub-1",
        { allow: () => allowed },
      );
      owner.emit({
        type: "fs.file.update",
        payload: {
          subscriptionId: owner.responseId,
          version: {
            status: "ready",
            cwd: "/repo/a",
            path: "hello.txt",
            modifiedAt: "2026-01-01T00:00:00.000Z",
            size: 1,
            revision: "r1",
            content: "hi",
            contentEncoding: "utf8",
            truncated: false,
            binary: false,
            language: null,
          },
        },
      });
    },
  );
  expect(sent).toEqual(["fs.file.update"]);

  allowed = false;
  await delivery.releaseDisallowed({ family: "files" });
  expect(stopped).toBe(1);
  expect(owner.signal.aborted).toBe(true);

  owner.emit({
    type: "fs.file.update",
    payload: {
      subscriptionId: owner.responseId,
      version: {
        status: "ready",
        cwd: "/repo/a",
        path: "hello.txt",
        modifiedAt: "2026-01-01T00:00:01.000Z",
        size: 2,
        revision: "r2",
        content: "no",
        contentEncoding: "utf8",
        truncated: false,
        binary: false,
        language: null,
      },
    },
  });
  expect(sent).toEqual(["fs.file.update"]);
  await delivery.close();
});
