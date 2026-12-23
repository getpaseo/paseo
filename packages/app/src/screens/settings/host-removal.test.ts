/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { selectHostRemovalKind, useHostRemovalConfirmation } from "./host-removal";

const signedInRemoteHost = {
  isConnected: true,
  credentialId: "cred_1",
  isLocalDaemon: false,
  isConfirmedNotLocalDaemon: true,
  stopsOwnedDaemon: false,
};

describe("selectHostRemovalKind", () => {
  it.each([
    ["a connected, signed-in remote host", {}, "leave"],
    ["an offline host", { isConnected: false }, "remove"],
    ["a host this device holds no credential on", { credentialId: undefined }, "remove"],
    ["a host that may yet prove to be local", { isConfirmedNotLocalDaemon: false }, "remove"],
    [
      "an attached local daemon",
      { isLocalDaemon: true, isConfirmedNotLocalDaemon: false },
      "removeLocalhost",
    ],
    [
      "the desktop's own daemon",
      { isLocalDaemon: true, isConfirmedNotLocalDaemon: false, stopsOwnedDaemon: true },
      "stopLocalhost",
    ],
  ])("treats %s as %s", (_, facts, expected) => {
    expect(selectHostRemovalKind({ ...signedInRemoteHost, ...facts })).toBe(expected);
  });
});

describe("useHostRemovalConfirmation", () => {
  it("keeps the wording it opened with while the connection drops", () => {
    const { result, rerender } = renderHook(useHostRemovalConfirmation, {
      initialProps: signedInRemoteHost,
    });

    act(() => result.current.open());
    rerender({ ...signedInRemoteHost, isConnected: false });

    expect(result.current).toMatchObject({ kind: "leave", isOpen: true });
  });

  it("follows the host again once closed", () => {
    const { result, rerender } = renderHook(useHostRemovalConfirmation, {
      initialProps: signedInRemoteHost,
    });

    act(() => result.current.open());
    rerender({ ...signedInRemoteHost, isConnected: false });
    act(() => result.current.close());

    expect(result.current).toMatchObject({ kind: "remove", isOpen: false });
  });
});
