import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import type * as DC from "@getpaseo/client/internal/daemon-client";
import { connectToDaemon } from "../../utils/client.js";
import { runLogsCommand } from "./logs.js";

vi.mock("../../utils/client.js", async (importOriginal: () => Promise<unknown>) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  connectToDaemon: vi.fn(),
}));

type FetchOptions = Parameters<DC.DaemonClient["fetchAgentTimeline"]>[1];

function makeClient(totalRows: number) {
  let received = 0;
  const client = {
    async fetchAgent({ agentId }: { agentId: string }) {
      return { agent: { id: agentId } };
    },
    async fetchAgentTimeline(_agentId: string, options?: FetchOptions) {
      const limit = options?.limit ?? 0;
      const all = Array.from({ length: totalRows }, (_, i) => i + 1);
      const before = options?.cursor ? all.filter((seq) => seq < options.cursor!.seq) : all;
      const slice = limit === 0 ? before : before.slice(-limit);
      received += slice.length;
      const entries = slice.map((seq) => ({
        item: { type: "user_message" as const, text: `row ${seq}` },
        seqStart: seq,
      }));
      const first = entries[0];
      return {
        epoch: "epoch",
        reset: false,
        staleCursor: false,
        gap: false,
        hasOlder: first !== undefined && first.seqStart > 1,
        startCursor: first ? { epoch: "epoch", seq: first.seqStart } : null,
        entries,
      } as unknown as DC.FetchAgentTimelinePayload;
    },
    async close() {},
  };
  return {
    client,
    get received() {
      return received;
    },
  };
}

describe("text tail paging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(connectToDaemon).mockReset();
  });

  it("text tail receives only a bounded number of rows", async () => {
    const harness = makeClient(405);
    vi.mocked(connectToDaemon).mockResolvedValue(harness.client as unknown as DC.DaemonClient);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await runLogsCommand(
      "agent",
      { tail: "5", daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" } },
      new Command(),
    );
    expect(harness.received).toBe(6);
    expect(logSpy).toHaveBeenCalledWith(
      "[User] row 401\n[User] row 402\n[User] row 403\n[User] row 404\n[User] row 405",
    );
  });
});
