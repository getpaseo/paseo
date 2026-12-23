/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { selectHostRemovalKind, useHostRemovalConfirmation } from "./host-removal";

const signedInRemoteHost = {
  revokesAccess: true,
  isLocalDaemon: false,
  isConfirmedNotLocalDaemon: true,
  stopsOwnedDaemon: false,
};

describe("selectHostRemovalKind", () => {
  it.each([
    ["a connected, signed-in remote host", {}, "leave"],
    ["a host that removal would not revoke access on", { revokesAccess: false }, "remove"],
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

function openOnSignedInHost() {
  const hook = renderHook(useHostRemovalConfirmation, { initialProps: signedInRemoteHost });
  act(() => hook.result.current.open());
  return hook;
}

const offline = { ...signedInRemoteHost, revokesAccess: false };

function confirm(hook: ReturnType<typeof openOnSignedInHost>): boolean {
  let confirmed = false;
  act(() => {
    confirmed = hook.result.current.confirm();
  });
  return confirmed;
}

describe("useHostRemovalConfirmation", () => {
  it("keeps the confirmed wording while removal drops the connection", () => {
    const hook = openOnSignedInHost();

    expect(confirm(hook)).toBe(true);
    hook.rerender(offline);

    expect(hook.result.current).toMatchObject({ kind: "leave", isOpen: true });
  });

  it("asks again, in current words, when the host changed before confirming", () => {
    const hook = openOnSignedInHost();
    hook.rerender(offline);

    expect(hook.result.current.kind).toBe("leave");
    expect(confirm(hook)).toBe(false);
    expect(hook.result.current).toMatchObject({ kind: "remove", isOpen: true });
    expect(confirm(hook)).toBe(true);
  });

  it("follows the host again once closed", () => {
    const hook = openOnSignedInHost();
    hook.rerender(offline);
    act(() => hook.result.current.close());

    expect(hook.result.current).toMatchObject({ kind: "remove", isOpen: false });
  });
});
