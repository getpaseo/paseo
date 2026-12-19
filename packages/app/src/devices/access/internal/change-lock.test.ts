import { describe, expect, it } from "vitest";
import { createChangeLock, runConfirmed, turnOnProtection } from "./change-lock";

function deferred() {
  let resolve: () => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("turnOnProtection", () => {
  it("tells a second request the first is still running without sending it, then finishes the first", async () => {
    const exclusive = createChangeLock();
    const first = deferred();
    const running = turnOnProtection(exclusive, () => first.promise);
    let sent = false;
    const second = await turnOnProtection(exclusive, async () => {
      sent = true;
    });
    expect(second).toEqual({ status: "busy" });
    expect(sent).toBe(false);
    first.resolve();
    expect(await running).toEqual({ status: "done" });
  });

  it("reports the host's message when the request fails and accepts a retry", async () => {
    const exclusive = createChangeLock();
    const failed = await turnOnProtection(exclusive, async () => {
      throw new Error("Only owners can do that.");
    });
    expect(failed).toEqual({ status: "failed", message: "Only owners can do that." });
    expect(await turnOnProtection(exclusive, async () => {})).toEqual({ status: "done" });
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
