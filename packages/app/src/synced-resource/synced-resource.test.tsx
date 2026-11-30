// @vitest-environment jsdom
import { AgentQueueResource } from "@getpaseo/protocol/messages";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { queueOf, startAgentQueueDaemon, type AgentQueueDaemon } from "@/test/agent-queue-daemon";
import { createHostSyncedResourceModel, useSyncedResource } from ".";

const daemons: AgentQueueDaemon[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

async function startDaemon(options?: Parameters<typeof startAgentQueueDaemon>[0]) {
  const daemon = await startAgentQueueDaemon(options);
  daemons.push(daemon);
  return daemon;
}

function queueModel(daemon: AgentQueueDaemon, options: { initialActive?: boolean } = {}) {
  return createHostSyncedResourceModel({
    serverId: "host",
    resource: AgentQueueResource,
    scope: { agentId: "agent" },
    feature: "agentMessageQueue",
    host: daemon.host,
    ...options,
  });
}

test("reads a snapshot, then follows pushed updates", async () => {
  const daemon = await startDaemon();
  daemon.publish("agent", queueOf("a"));
  const model = queueModel(daemon);
  const initial = model.getSnapshot();
  expect(initial).toEqual({ status: "loading", data: null, error: null });
  expect(model.getSnapshot()).toBe(initial);

  const unsubscribe = model.subscribe(() => {});
  await daemon.settle();
  expect(model.getSnapshot()).toEqual({ status: "ready", data: queueOf("a"), error: null });
  expect(model.getSnapshot()).toBe(model.getSnapshot());

  daemon.publish("agent", queueOf("a", "b"));
  expect(model.getSnapshot()).toEqual({ status: "ready", data: queueOf("a", "b"), error: null });

  unsubscribe();
  await daemon.settle();
  expect(daemon.liveSubscriptions()).toEqual([]);
});

test("reports a failed read and reads again on retry", async () => {
  const daemon = await startDaemon();
  daemon.publish("agent", queueOf("a"));
  daemon.failNextList("queue unavailable");
  const model = queueModel(daemon);
  const unsubscribe = model.subscribe(() => {});
  await daemon.settle();
  expect(model.getSnapshot()).toMatchObject({ status: "error", data: null });
  expect(model.getSnapshot().error?.message).toBe("queue unavailable");

  model.retry();
  await daemon.settle();

  expect(model.getSnapshot()).toEqual({ status: "ready", data: queueOf("a"), error: null });
  unsubscribe();
});

test("holds a host subscription only while active, and resumes from its cursor", async () => {
  const daemon = await startDaemon();
  daemon.publish("agent", queueOf("a"));
  const model = queueModel(daemon, { initialActive: false });
  const unsubscribe = model.subscribe(() => {});
  await daemon.settle();
  expect(daemon.requestCount()).toBe(0);
  expect(model.getSnapshot()).toEqual({ status: "loading", data: null, error: null });

  model.setActive(true);
  await daemon.settle();
  expect(daemon.liveSubscriptions()).toEqual(["agent"]);
  const data = model.getSnapshot().data;

  model.setActive(false);
  expect(model.getSnapshot()).toEqual({ status: "stale", data, error: null });
  await daemon.settle();
  expect(daemon.liveSubscriptions()).toEqual([]);

  model.setActive(true);
  expect(model.getSnapshot()).toEqual({ status: "stale", data, error: null });
  await daemon.settle();

  expect(daemon.listRequests().map((request) => request.sync)).toEqual([
    undefined,
    { generation: "generation-1", afterSeq: 1 },
  ]);
  expect(daemon.listAnswers).toEqual(["snapshot", "unchanged"]);
  expect(model.getSnapshot()).toEqual({ status: "ready", data, error: null });
  unsubscribe();
});

test("shares one host subscription between two models of the same resource and scope", async () => {
  const daemon = await startDaemon();
  const first = queueModel(daemon);
  const second = queueModel(daemon);
  const unsubscribeFirst = first.subscribe(() => {});
  const unsubscribeSecond = second.subscribe(() => {});
  await daemon.settle();
  expect(daemon.listRequests()).toHaveLength(1);

  unsubscribeFirst();
  daemon.publish("agent", queueOf("a"));
  await daemon.settle();
  expect(second.getSnapshot().data).toEqual(queueOf("a"));
  expect(daemon.liveSubscriptions()).toEqual(["agent"]);

  unsubscribeSecond();
  await daemon.settle();
  expect(daemon.liveSubscriptions()).toEqual([]);
});

test("reads as empty and asks nothing of a host without the feature", async () => {
  const daemon = await startDaemon({ features: { ownedSubscriptions: true } });
  const model = queueModel(daemon);
  const unsubscribe = model.subscribe(() => {});
  await daemon.settle();
  model.retry();
  await daemon.settle();

  expect(model.getSnapshot()).toEqual({ status: "ready", data: null, error: null });
  expect(daemon.requestCount()).toBe(0);
  unsubscribe();
});

test("keeps the last data while disconnected and resumes from its cursor", async () => {
  const daemon = await startDaemon();
  daemon.publish("agent", queueOf("a"));
  const model = queueModel(daemon);
  const unsubscribe = model.subscribe(() => {});
  await daemon.settle();

  daemon.disconnect();
  expect(model.getSnapshot()).toEqual({ status: "stale", data: queueOf("a"), error: null });
  await daemon.reconnect();
  await daemon.settle();

  expect(daemon.listAnswers).toEqual(["snapshot", "unchanged"]);
  expect(model.getSnapshot()).toEqual({ status: "ready", data: queueOf("a"), error: null });

  daemon.disconnect();
  daemon.publish("agent", queueOf());
  await daemon.reconnect();
  await daemon.settle();

  expect(daemon.listAnswers).toEqual(["snapshot", "unchanged", "snapshot"]);
  expect(model.getSnapshot()).toEqual({ status: "ready", data: queueOf(), error: null });
  unsubscribe();
});

test("useSyncedResource follows the retained panel and ignores a new scope object", async () => {
  const daemon = await startDaemon();
  daemon.publish("hook-agent", queueOf("a"));
  daemon.publish("other-agent", queueOf("b"));
  const store = getHostRuntimeStore();
  await store.upsertDirectConnection({
    serverId: "srv_agent_queue",
    endpoint: "localhost:1",
    existingClient: daemon.client,
  });
  let panelActive = false;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <RetainedPanelActivity active={panelActive}>{children}</RetainedPanelActivity>
  );
  const rendered = renderHook(
    // A new scope object every render, as an inline `{ agentId }` is.
    (agentId: string) =>
      useSyncedResource(
        "srv_agent_queue",
        AgentQueueResource,
        { agentId },
        {
          feature: "agentMessageQueue",
        },
      ),
    { initialProps: "hook-agent", wrapper },
  );
  const settle = () => act(daemon.settle);

  await settle();
  expect(daemon.listRequests()).toEqual([]);

  panelActive = true;
  rendered.rerender("hook-agent");
  await settle();
  expect(rendered.result.current).toMatchObject({ status: "ready", data: queueOf("a") });

  rendered.rerender("hook-agent");
  rendered.rerender("hook-agent");
  await settle();
  expect(daemon.listRequests()).toHaveLength(1);
  expect(daemon.liveSubscriptions()).toEqual(["hook-agent"]);

  panelActive = false;
  rendered.rerender("hook-agent");
  await settle();
  expect(rendered.result.current).toMatchObject({ status: "stale", data: queueOf("a") });
  expect(daemon.liveSubscriptions()).toEqual([]);

  panelActive = true;
  rendered.rerender("other-agent");
  await settle();
  expect(rendered.result.current).toMatchObject({ status: "ready", data: queueOf("b") });
  expect(daemon.liveSubscriptions()).toEqual(["other-agent"]);

  rendered.unmount();
  await settle();
  expect(daemon.liveSubscriptions()).toEqual([]);
  await store.removeHost("srv_agent_queue");
});
