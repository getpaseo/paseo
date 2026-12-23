import { describe, expect, it } from "vitest";
import type { DesktopDaemonStatus } from "@/desktop/daemon/desktop-daemon";
import { readLocalDaemonIdentity } from "./use-is-local-daemon";

/** A reading of an external daemon that answered, naming `knownServerId`. */
function reading(
  daemon: Partial<Pick<DesktopDaemonStatus, "status" | "ownedByDesktop">>,
  knownServerId: string | null = "srv_mine",
) {
  const status: DesktopDaemonStatus = {
    serverId: knownServerId ?? "",
    status: "running",
    listen: null,
    hostname: null,
    pid: null,
    home: "",
    version: null,
    desktopManaged: true,
    ownedByDesktop: false,
    startedAt: null,
    error: null,
    ...daemon,
  };
  return { status, failure: null, knownServerId };
}

describe("readLocalDaemonIdentity", () => {
  it("names the desktop's own daemon once the desktop reports its id", () => {
    expect(readLocalDaemonIdentity(reading({}))).toEqual({
      status: "resolved",
      serverId: "srv_mine",
      runsOwnedDaemon: false,
    });
  });

  it("says when the desktop runs the daemon it started", () => {
    for (const status of ["running", "starting"] as const) {
      expect(readLocalDaemonIdentity(reading({ ownedByDesktop: true, status }))).toEqual({
        status: "resolved",
        serverId: "srv_mine",
        runsOwnedDaemon: true,
      });
    }
    expect(
      readLocalDaemonIdentity(reading({ ownedByDesktop: true, status: "stopped" })),
    ).toMatchObject({ runsOwnedDaemon: false });
  });

  it("has no daemon of its own when it has only ever seen it stopped", () => {
    expect(readLocalDaemonIdentity(reading({ status: "stopped" }, null))).toEqual({
      status: "resolved",
      serverId: null,
      runsOwnedDaemon: false,
    });
  });

  it("does not take a missing id for an answer while the daemon starts", () => {
    expect(readLocalDaemonIdentity(reading({ status: "starting" }, null))).toEqual({
      status: "loading",
    });
  });

  it("keeps its own id, but not what the daemon is doing, when a read fails", () => {
    const stillMine = { status: "resolved", serverId: "srv_mine", runsOwnedDaemon: null };

    expect(readLocalDaemonIdentity(reading({ status: "errored", ownedByDesktop: true }))).toEqual(
      stillMine,
    );
    expect(
      readLocalDaemonIdentity({ ...reading({ ownedByDesktop: true }), failure: "IPC is gone" }),
    ).toEqual(stillMine);
  });

  it("has no answer when the daemon errored or could not be read before naming itself", () => {
    expect(readLocalDaemonIdentity(reading({ status: "errored" }, null))).toEqual({
      status: "error",
    });
    expect(readLocalDaemonIdentity({ status: null, failure: "gone", knownServerId: null })).toEqual(
      { status: "error" },
    );
  });
});
