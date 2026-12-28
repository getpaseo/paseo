import { describe, expect, it } from "vitest";
import type { HostOutcome } from "./operations";
import { createSourceInstall, type SourceInstall, type SourceInstallState } from "./source-install";

const targets = [
  { serverId: "laptop", enablePlugins: false },
  { serverId: "desk", enablePlugins: false },
];
const done = (serverId: string): HostOutcome => ({ serverId, subject: "source", status: "done" });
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

/** Every state the sheet is told about, in order. */
function watch(install: SourceInstall) {
  const seen: SourceInstallState[] = [];
  const dismiss = install.subscribe(() => void seen.push(install.getState()));
  return { seen, dismiss };
}

describe("createSourceInstall", () => {
  it("shows a partial failure to whoever watches and offers only the failed hosts again", async () => {
    const install = createSourceInstall();
    const { commands, finish, reported } = heldCommands();
    const { seen } = watch(install);

    const ending = install.start(commands, "npm:notes", targets);
    expect(seen).toEqual([{ running: true, failures: [] }]);
    finish([done("laptop"), failed]);

    expect(await ending).toEqual(["desk"]);
    expect(seen.slice(1)).toEqual([
      { running: false, failures: [{ serverId: "desk", error: "Out of disk space" }] },
    ]);
    expect(reported).toEqual([]);
  });

  it("asks for no retry once every host has the plugin", async () => {
    const install = createSourceInstall();
    const { commands, finish } = heldCommands();
    const { seen } = watch(install);
    const ending = install.start(commands, "npm:notes", targets);
    finish([done("laptop"), done("desk")]);
    expect(await ending).toEqual([]);
    expect(seen.at(-1)).toEqual({ running: false, failures: [] });
  });

  it("reports failures as a toast when it is dismissed midway", async () => {
    const install = createSourceInstall();
    const { commands, finish, reported } = heldCommands();
    const { dismiss } = watch(install);
    const ending = install.start(commands, "npm:notes", targets);
    dismiss();
    finish([done("laptop"), failed]);
    expect(await ending).toBeNull();
    expect(reported).toEqual([[done("laptop"), failed]]);
  });
});
