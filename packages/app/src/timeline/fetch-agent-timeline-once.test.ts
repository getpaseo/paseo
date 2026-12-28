import { expect, test } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { fetchAgentTimelineOnce } from "./fetch-agent-timeline-once";

type TimelinePage = Awaited<ReturnType<DaemonClient["fetchAgentTimeline"]>>;

test("concurrent identical timeline reads share one request", async () => {
  let resolvePage: (page: TimelinePage) => void = () => {};
  const page = new Promise<TimelinePage>((resolve) => {
    resolvePage = resolve;
  });
  const requests: Array<{ agentId: string; direction: string }> = [];
  const client = {
    fetchAgentTimeline: async (
      agentId: string,
      request: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
    ) => {
      requests.push({ agentId, direction: request?.direction ?? "tail" });
      return page;
    },
  };
  const request = { direction: "tail" as const, limit: 100, projection: "projected" as const };

  const first = fetchAgentTimelineOnce(client, "agent", request);
  const second = fetchAgentTimelineOnce(client, "agent", request);
  resolvePage({ hasNewer: false } as TimelinePage);

  await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  expect(requests).toEqual([{ agentId: "agent", direction: "tail" }]);
});

test("a fresh read is sent after the call, and later identical reads share it", async () => {
  const answers: Array<(page: TimelinePage) => void> = [];
  const client = {
    fetchAgentTimeline: () => new Promise<TimelinePage>((resolve) => answers.push(resolve)),
  };
  const request = { direction: "tail" as const, limit: 100, projection: "projected" as const };
  const page = (requestId: string) => ({ requestId }) as TimelinePage;

  const earlier = fetchAgentTimelineOnce(client, "agent", request);
  const fresh = fetchAgentTimelineOnce(client, "agent", request, { fresh: true });
  expect(answers).toHaveLength(2);
  answers[0](page("earlier"));
  await expect(earlier).resolves.toEqual(page("earlier"));

  const later = fetchAgentTimelineOnce(client, "agent", request);
  expect(answers).toHaveLength(2);
  answers[1](page("fresh"));
  await expect(Promise.all([fresh, later])).resolves.toEqual([page("fresh"), page("fresh")]);
});
