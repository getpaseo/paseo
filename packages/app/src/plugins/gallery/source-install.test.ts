import { describe, expect, it } from "vitest";
import type { HostOutcome } from "./operations";
import { createSourceInstall } from "./source-install";

const targets = [
  { serverId: "laptop", enablePlugins: false },
  { serverId: "desk", enablePlugins: false },
];
const done: HostOutcome = { serverId: "laptop", subject: "source", status: "done" };
const failed: HostOutcome = {
  serverId: "desk",
  subject: "source",
  status: "failed",
  error: "Out of disk space",
};

/** Commands whose install ends when the test says so, remembering what was reported as a toast. */
function heldCommands() {
  const { promise, resolve: finish } = Promise.withResolvers<HostOutcome[]>();
  const reported: HostOutcome[][] = [];
  return {
    finish,
    reported,
    commands: {
      installSource: () => promise,
      reportFailures: (outcomes: readonly HostOutcome[]) => void reported.push([...outcomes]),
    },
  };
}

describe("createSourceInstall", () => {
  it("shows a partial failure to whoever watches and offers only the failed hosts again", async () => {
    const install = createSourceInstall();
    const { commands, finish, reported } = heldCommands();
    install.subscribe(() => {});

    const ending = install.start(commands, "npm:notes", targets);
    expect(install.getState()).toEqual({ running: true, failures: [] });
    finish([done, failed]);

    expect(await ending).toEqual(["desk"]);
    expect(install.getState()).toEqual({
      running: false,
      failures: [{ serverId: "desk", error: "Out of disk space" }],
    });
    expect(reported).toEqual([]);
  });

  it("asks for no retry once every host has the plugin", async () => {
    const install = createSourceInstall();
    const { commands, finish } = heldCommands();
    install.subscribe(() => {});
    const ending = install.start(commands, "npm:notes", targets);
    finish([done]);
    expect(await ending).toEqual([]);
  });

  it("reports failures as a toast when it is dismissed midway", async () => {
    const install = createSourceInstall();
    const { commands, finish, reported } = heldCommands();
    const dismiss = install.subscribe(() => {});
    const ending = install.start(commands, "npm:notes", targets);
    dismiss();
    finish([done, failed]);
    expect(await ending).toBeNull();
    expect(reported).toEqual([[done, failed]]);
  });
});
