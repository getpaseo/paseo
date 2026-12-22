import { describe, expect, it } from "vitest";
import { readLocalDaemonIdentity } from "./use-is-local-daemon";

describe("readLocalDaemonIdentity", () => {
  it("names the desktop's own daemon once the desktop reports its id", () => {
    expect(readLocalDaemonIdentity({ status: "running", serverId: " srv_mine " })).toEqual({
      status: "resolved",
      serverId: "srv_mine",
    });
    expect(readLocalDaemonIdentity({ status: "starting", serverId: "srv_mine" })).toEqual({
      status: "resolved",
      serverId: "srv_mine",
    });
  });

  it("has no daemon of its own when the desktop's is stopped", () => {
    expect(readLocalDaemonIdentity({ status: "stopped", serverId: "" })).toEqual({
      status: "resolved",
      serverId: null,
    });
  });

  it("does not take a missing id for an answer while the daemon starts or errors", () => {
    expect(readLocalDaemonIdentity({ status: "starting", serverId: "" })).toEqual({
      status: "loading",
    });
    expect(readLocalDaemonIdentity({ status: "errored", serverId: "" })).toEqual({
      status: "error",
    });
  });
});
