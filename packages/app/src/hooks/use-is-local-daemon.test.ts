import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { localDaemonIdentityQuery, readLocalDaemonIdentity } from "./use-is-local-daemon";

const owned = { ownedByDesktop: true };
const external = { ownedByDesktop: false };

describe("readLocalDaemonIdentity", () => {
  it("names the desktop's own daemon once the desktop reports its id", () => {
    expect(
      readLocalDaemonIdentity({ ...external, status: "running", serverId: " srv_mine " }),
    ).toEqual({ status: "resolved", serverId: "srv_mine", runsOwnedDaemon: false });
  });

  it("says when the desktop runs the daemon it started", () => {
    for (const status of ["running", "starting"] as const) {
      expect(readLocalDaemonIdentity({ ...owned, status, serverId: "srv_mine" })).toEqual({
        status: "resolved",
        serverId: "srv_mine",
        runsOwnedDaemon: true,
      });
    }
    expect(
      readLocalDaemonIdentity({ ...owned, status: "stopped", serverId: "srv_mine" }),
    ).toMatchObject({ runsOwnedDaemon: false });
  });

  it("has no daemon of its own when it has only ever seen it stopped", () => {
    expect(readLocalDaemonIdentity({ ...external, status: "stopped", serverId: "" })).toEqual({
      status: "resolved",
      serverId: null,
      runsOwnedDaemon: false,
    });
  });

  it("still knows its own daemon after that daemon stops", () => {
    expect(
      readLocalDaemonIdentity({ ...external, status: "stopped", serverId: "" }, "srv_mine"),
    ).toEqual({ status: "resolved", serverId: "srv_mine", runsOwnedDaemon: false });
  });

  it("does not take a missing id for an answer while the daemon starts or errors", () => {
    expect(readLocalDaemonIdentity({ ...external, status: "starting", serverId: "" })).toEqual({
      status: "loading",
    });
    expect(readLocalDaemonIdentity({ ...external, status: "errored", serverId: "" })).toEqual({
      status: "error",
    });
  });
});

describe("localDaemonIdentityQuery", () => {
  it("does not forget its own daemon over a failed reading", async () => {
    const readings = [
      { ...owned, status: "running", serverId: "srv_mine" },
      { ...external, status: "errored", serverId: "" },
      { ...external, status: "stopped", serverId: "" },
    ] as const;
    let next = 0;
    const queryClient = new QueryClient();
    const query = localDaemonIdentityQuery(queryClient, async () => readings[next++]!);

    await queryClient.fetchQuery(query);
    await expect(queryClient.fetchQuery({ ...query, retry: false })).rejects.toThrow("unavailable");

    await expect(queryClient.fetchQuery(query)).resolves.toEqual({
      status: "resolved",
      serverId: "srv_mine",
      runsOwnedDaemon: false,
    });
    queryClient.clear();
  });
});
