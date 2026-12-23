import { describe, expect, it } from "vitest";
import type { LinkPairing } from "@/runtime/host-runtime";
import { createAddHostFlow as createFlow, type AddHostSession } from "./model";

type AddHostFlow = ReturnType<typeof createFlow>;

/** A runtime whose attempts at opened links stay under way. */
function createAddHostFlow() {
  const attempts: Array<{ link: string; signal: AbortSignal | undefined }> = [];
  const unused = () => Promise.reject(new Error("The flow only pairs opened links"));
  const beginLinkPairing = (): LinkPairing => ({
    submit: unused,
    submitDirect: unused,
    submitExternal: (link, signal) => {
      attempts.push({ link, signal });
      return new Promise(() => undefined);
    },
  });
  return {
    ...createFlow({ beginLinkPairing }),
    pairedLinks: () => attempts.map(({ link, signal }) => [link, signal?.aborted]),
  };
}

describe("add host flow", () => {
  it("closes before notifying the consumer and ignores duplicate completion", () => {
    const flow = createAddHostFlow();
    const added: string[] = [];
    flow.open({
      onAdded: (serverId) => {
        expect(flow.store.getState().session).toBeNull();
        added.push(serverId);
      },
    });
    const session = flow.store.getState().session!;
    session.choose("direct");
    session.complete({ serverId: "new-host" });
    session.complete({ serverId: "new-host" });
    expect(added).toEqual(["new-host"]);
  });

  it("cancels without a success action and accepts a fresh request", () => {
    const flow = createAddHostFlow();
    const added: string[] = [];
    flow.open({ onAdded: (id) => added.push(id) });
    const cancelled = flow.store.getState().session!;
    cancelled.choose("scan");
    cancelled.close();
    expect(flow.store.getState().session).toBeNull();
    flow.open({ method: "link" });
    const current = flow.store.getState().session!;
    cancelled.complete({ serverId: "late-result" });
    cancelled.close();
    expect(flow.store.getState().session).toBe(current);
    expect(current.step.getState()).toEqual({ method: "link" });
    expect(added).toEqual([]);
    current.complete({ serverId: "new-host" });
    expect(flow.store.getState().session).toBeNull();
  });

  it("returns to method selection within the same request", () => {
    const flow = createAddHostFlow();
    flow.open();
    const session = flow.store.getState().session!;
    session.choose("ssh");
    session.choose(null);
    expect(flow.store.getState().session).toBe(session);
    expect(session.step.getState()).toEqual({ method: null });
  });

  it.each([
    ["is closed", (session: AddHostSession) => session.close()],
    ["completes", (session: AddHostSession) => session.complete({ serverId: "host-1" })],
    ["is replaced by a new one", (_: AddHostSession, flow: AddHostFlow) => flow.open()],
    ["goes away with its flow", (_: AddHostSession, flow: AddHostFlow) => flow.dispose()],
  ])("ends its pairing attempt when the session %s", async (_end, end) => {
    const flow = createAddHostFlow();
    flow.open({ method: "link" });
    const session = flow.store.getState().session!;
    const signal = await session.attempt(async (attempt) => attempt);
    session.choose("direct");
    expect(signal.aborted).toBe(false);

    end(session, flow);

    expect(signal.aborted).toBe(true);
  });

  it("ends the previous pairing attempt when another starts, and starts none once over", async () => {
    const flow = createAddHostFlow();
    flow.open({ method: "link" });
    const session = flow.store.getState().session!;

    const first = await session.attempt(async (signal) => signal);
    const second = await session.attempt(async (signal) => signal);
    expect([first.aborted, second.aborted]).toEqual([true, false]);

    flow.open();
    const late = await session.attempt(async (signal) => signal);
    expect(late.aborted).toBe(true);
  });

  it("starts an opened link's request on the pairing sheet, already pairing it", () => {
    const flow = createAddHostFlow();
    flow.open({ openedLink: "relay://first" });
    const session = flow.store.getState().session!;

    expect(session.step.getState()).toEqual({ method: "link" });
    expect(session.opened?.link).toBe("relay://first");
    expect(flow.pairedLinks()).toEqual([["relay://first", false]]);
  });

  it("cancels an opened link's attempt when another link is opened or the sheet closes", () => {
    const flow = createAddHostFlow();
    flow.open({ openedLink: "relay://first" });
    flow.open({ openedLink: "relay://second" });
    expect(flow.pairedLinks()).toEqual([
      ["relay://first", true],
      ["relay://second", false],
    ]);

    flow.store.getState().session!.close();

    expect(flow.pairedLinks()).toEqual([
      ["relay://first", true],
      ["relay://second", true],
    ]);
  });

  it("notifies onDismiss once on close and does not notify it on completion", () => {
    const flow = createAddHostFlow();
    let dismissCount = 0;
    const added: string[] = [];

    flow.open({
      onAdded: (id) => added.push(id),
      onDismiss: () => {
        expect(flow.store.getState().session).toBeNull();
        dismissCount += 1;
      },
    });
    const dismissed = flow.store.getState().session!;
    dismissed.close();
    dismissed.close();
    expect(dismissCount).toBe(1);
    expect(added).toEqual([]);

    flow.open({
      onAdded: (id) => added.push(id),
      onDismiss: () => {
        dismissCount += 1;
      },
    });
    const completed = flow.store.getState().session!;
    completed.complete({ serverId: "host-1" });
    completed.close();
    expect(added).toEqual(["host-1"]);
    expect(dismissCount).toBe(1);
  });
});
