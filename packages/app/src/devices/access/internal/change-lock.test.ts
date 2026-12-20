import { describe, expect, it } from "vitest";
import {
  createChangeLock,
  removePasswordAndDisable,
  runConfirmed,
  runFromSheet,
} from "./change-lock";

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

describe("removePasswordAndDisable", () => {
  it("removes the password, disables, then forgets it, holding the lock throughout", async () => {
    const exclusive = createChangeLock();
    const removal = deferred();
    const disabling = deferred();
    const disableStarted = deferred();
    const sent: string[] = [];
    const running = removePasswordAndDisable(
      exclusive,
      {
        remove: async () => {
          sent.push("remove password");
          await removal.promise;
        },
        forget: async () => {
          sent.push("forget password");
        },
      },
      async () => {
        sent.push("disable");
        disableStarted.resolve();
        await disabling.promise;
      },
    );
    expect(await runFromSheet(exclusive, async () => {})).toEqual({ status: "busy" });
    expect(sent).toEqual(["remove password"]);
    removal.resolve();
    await disableStarted.promise;
    expect(await runFromSheet(exclusive, async () => {})).toEqual({ status: "busy" });
    expect(sent).toEqual(["remove password", "disable"]);
    disabling.resolve();
    expect(await running).toEqual({ status: "done" });
    expect(sent).toEqual(["remove password", "disable", "forget password"]);
  });

  it("reports an incomplete change, and forgets the removed password, when disabling fails", async () => {
    const sent: string[] = [];
    const denied = new Error("Permission denied");
    const outcome = await removePasswordAndDisable(
      createChangeLock(),
      {
        remove: async () => {},
        forget: async () => {
          sent.push("forget password");
        },
      },
      async () => {
        throw denied;
      },
    );
    expect(outcome).toEqual({ status: "incomplete", error: denied });
    expect(sent).toEqual(["forget password"]);
  });

  it("reports an incomplete change when the removed password cannot be forgotten", async () => {
    const unsaved = new Error("Storage is full");
    const outcome = await removePasswordAndDisable(
      createChangeLock(),
      {
        remove: async () => {},
        forget: async () => {
          throw unsaved;
        },
      },
      async () => {},
    );
    expect(outcome).toEqual({ status: "incomplete", error: unsaved });
  });

  it("changes nothing else when the password is not removed", async () => {
    const sent: string[] = [];
    const failed = removePasswordAndDisable(
      createChangeLock(),
      {
        remove: async () => {
          throw new Error("Current password is incorrect");
        },
        forget: async () => {
          sent.push("forget password");
        },
      },
      async () => {
        sent.push("disable");
      },
    );
    await expect(failed).rejects.toThrow("Current password is incorrect");
    expect(sent).toEqual([]);
  });
});
