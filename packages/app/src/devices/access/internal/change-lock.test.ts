import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { describe, expect, it } from "vitest";
import { createChangeLock, runConfirmed, runFromSheet } from "./change-lock";

function deferred() {
  let resolve: () => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("runFromSheet", () => {
  it("tells a second request the first is still running without sending it, then finishes the first", async () => {
    const exclusive = createChangeLock();
    const first = deferred();
    const running = runFromSheet(exclusive, () => first.promise);
    let sent = false;
    const second = await runFromSheet(exclusive, async () => {
      sent = true;
    });
    expect(second).toEqual({ status: "busy" });
    expect(sent).toBe(false);
    first.resolve();
    expect(await running).toEqual({ status: "done" });
  });

  it("reports the host's message when the request fails and accepts a retry", async () => {
    const exclusive = createChangeLock();
    const failed = await runFromSheet(exclusive, async () => {
      throw new Error("Only owners can do that.");
    });
    expect(failed).toEqual({ status: "failed", message: "Only owners can do that." });
    expect(await runFromSheet(exclusive, async () => {})).toEqual({ status: "done" });
  });

  it("tells a lost connection from a refusal and accepts a retry", async () => {
    const exclusive = createChangeLock();
    const lost = await runFromSheet(exclusive, async () => {
      throw new DaemonConnectionError("Transport closed (code 0)");
    });
    expect(lost).toEqual({ status: "connection_lost" });
    expect(await runFromSheet(exclusive, async () => {})).toEqual({ status: "done" });
  });
});

describe("runFromSheet with an answer that is not a change", () => {
  it("reports that the host asks first, and accepts the confirmed retry", async () => {
    const exclusive = createChangeLock();
    const send = (confirmed: boolean) =>
      runFromSheet(
        exclusive,
        async () => ({ confirmationRequired: !confirmed }),
        (answer) => ({ status: answer.confirmationRequired ? "confirmation_required" : "done" }),
      );
    expect(await send(false)).toEqual({ status: "confirmation_required" });
    expect(await send(true)).toEqual({ status: "done" });
  });
});

describe("runConfirmed", () => {
  it("sends nothing when the confirmation is declined, and the next change runs", async () => {
    const exclusive = createChangeLock();
    const sent: string[] = [];
    await runConfirmed(
      exclusive,
      async () => false,
      async () => {
        sent.push("revoke");
      },
    );
    expect(sent).toEqual([]);

    await runConfirmed(
      exclusive,
      async () => true,
      async () => {
        sent.push("revoke");
      },
    );
    expect(sent).toEqual(["revoke"]);
  });

  it("ignores a change started while another one waits for its confirmation", async () => {
    const exclusive = createChangeLock();
    const answer = deferred();
    const sent: string[] = [];
    const confirmLater = async () => {
      await answer.promise;
      return true;
    };
    const first = runConfirmed(exclusive, confirmLater, async () => {
      sent.push("first");
    });
    await runConfirmed(
      exclusive,
      async () => true,
      async () => {
        sent.push("second");
      },
    );
    answer.resolve();
    await first;
    expect(sent).toEqual(["first"]);
  });
});
