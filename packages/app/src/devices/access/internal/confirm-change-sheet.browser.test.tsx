import type { ReactNode } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { AccessControlEffects } from "./access-control-effects";
import { AccessControlSheet } from "./access-control-sheet";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { RelayTurnOffEffects } from "@/devices/relay-turn-off";
import type { SheetOutcome } from "./change-lock";
import { RelayTurnOffSheet } from "./relay-turn-off-sheet";
import type { SignOutEffects } from "./sign-out-effects";
import { SignOutSheet } from "./sign-out-sheet";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { confirm: () => promise, resolve };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const NOOP = () => {};
const BUSY_OUTCOME = async (): Promise<SheetOutcome> => ({ status: "busy" });

const TURN_ON_EFFECTS: AccessControlEffects = {
  sentence: "turn_on_signs_in",
  accountName: "Mo",
  signInAfter: "invite_required",
  connections: {
    clientsStatus: "ready",
    staysSignedIn: [],
    disconnects: [],
  },
};

const TURN_ON_BEHIND_PASSWORD_EFFECTS: AccessControlEffects = {
  ...TURN_ON_EFFECTS,
  sentence: "turn_on_signs_in_and_closes_relay_behind_password",
  signInAfter: "password_or_invite_required",
};

const TURN_OFF_EFFECTS: AccessControlEffects = {
  sentence: "turn_off",
  accountName: null,
  signInAfter: "not_required_on_direct",
  connections: null,
};

const SIGN_OUT_EFFECTS: SignOutEffects = {
  kind: "may_return",
  signInAfter: "invite_required",
  lockedOut: [],
};

function relaySession(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    principalId: "owner",
    isCurrentSession: false,
    name: sessionId,
    platform: null,
    clientType: "mobile",
    appVersion: "0.23.0",
    transport: "relay",
    permissions: [],
    connectedAt: "2026-12-01T10:00:00.000Z",
    socketCount: 1,
    ...overrides,
  };
}

const THIS_DEVICE = relaySession("Pixel 10", { isCurrentSession: true });
const TABLET = relaySession("iPad Pro");
const TABLET_ONLY: RelayTurnOffEffects = {
  disconnectsThisDevice: false,
  deviceCount: 1,
  sessions: [TABLET],
};
const NOBODY_LEFT: RelayTurnOffEffects = {
  disconnectsThisDevice: false,
  deviceCount: 0,
  sessions: [],
};

function renderSheet(ui: ReactNode) {
  return render(<CoreRegistriesProvider>{ui}</CoreRegistriesProvider>);
}

afterEach(() => {
  cleanup();
});

describe("ConfirmChangeSheet saving labels, error prefixes, and button stability", () => {
  it("shows Turning on... without shifting Cancel or Confirm and prefixes failures on AccessControlSheet", async () => {
    const pending = deferred<SheetOutcome>();
    const screen = renderSheet(
      <AccessControlSheet
        change="turn_on"
        hostName="devbox"
        effects={TURN_ON_EFFECTS}
        onConfirm={pending.confirm}
        onClose={NOOP}
      />,
    );

    const cancel = screen.getByTestId("turn-on-access-control-cancel");
    const confirm = screen.getByTestId("turn-on-access-control-confirm");
    await nextFrame();
    const cancelBefore = cancel.getBoundingClientRect();
    const confirmBefore = confirm.getBoundingClientRect();
    expect(confirm.textContent).toBe("Turn on");

    await userEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe("Turning on..."));
    await nextFrame();

    const cancelSaving = cancel.getBoundingClientRect();
    const confirmSaving = confirm.getBoundingClientRect();
    expect(Math.abs(cancelSaving.left - cancelBefore.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(cancelSaving.width - cancelBefore.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(confirmSaving.left - confirmBefore.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(confirmSaving.width - confirmBefore.width)).toBeLessThanOrEqual(0.5);

    pending.resolve({ status: "failed", message: "Permission denied" });
    await waitFor(() =>
      expect(screen.getByTestId("turn-on-access-control-error").textContent).toBe(
        "Couldn't update access control: Permission denied",
      ),
    );
  });

  it("shows Signing out... without shifting Cancel or Confirm and prefixes failures on SignOutSheet (device)", async () => {
    const pending = deferred<SheetOutcome>();
    const screen = renderSheet(
      <SignOutSheet
        target="device"
        name="Pixel 10"
        hostName="devbox"
        effects={SIGN_OUT_EFFECTS}
        nowMs={Date.now()}
        onConfirm={pending.confirm}
        onClose={NOOP}
      />,
    );

    const cancel = screen.getByTestId("sign-out-device-cancel");
    const confirm = screen.getByTestId("sign-out-device-confirm");
    await nextFrame();
    const cancelBefore = cancel.getBoundingClientRect();
    const confirmBefore = confirm.getBoundingClientRect();
    expect(confirm.textContent).toBe("Sign out");

    await userEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe("Signing out..."));
    await nextFrame();

    const cancelSaving = cancel.getBoundingClientRect();
    const confirmSaving = confirm.getBoundingClientRect();
    expect(Math.abs(cancelSaving.left - cancelBefore.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(confirmSaving.left - confirmBefore.left)).toBeLessThanOrEqual(0.5);

    pending.resolve({ status: "failed", message: "Device not found" });
    await waitFor(() =>
      expect(screen.getByTestId("sign-out-device-error").textContent).toBe(
        "Couldn't sign out device: Device not found",
      ),
    );
  });

  it("shows Removing... without shifting Cancel or Confirm and prefixes failures on SignOutSheet (person)", async () => {
    const pending = deferred<SheetOutcome>();
    const screen = renderSheet(
      <SignOutSheet
        target="person"
        name="Alex"
        hostName="devbox"
        effects={SIGN_OUT_EFFECTS}
        nowMs={Date.now()}
        onConfirm={pending.confirm}
        onClose={NOOP}
      />,
    );

    const cancel = screen.getByTestId("remove-person-cancel");
    const confirm = screen.getByTestId("remove-person-confirm");
    await nextFrame();
    const cancelBefore = cancel.getBoundingClientRect();
    const confirmBefore = confirm.getBoundingClientRect();
    expect(confirm.textContent).toBe("Remove");

    await userEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe("Removing..."));
    await nextFrame();

    const cancelSaving = cancel.getBoundingClientRect();
    const confirmSaving = confirm.getBoundingClientRect();
    expect(Math.abs(cancelSaving.left - cancelBefore.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(confirmSaving.left - confirmBefore.left)).toBeLessThanOrEqual(0.5);

    pending.resolve({ status: "failed", message: "Owner account cannot be removed" });
    await waitFor(() =>
      expect(screen.getByTestId("remove-person-error").textContent).toBe(
        "Couldn't remove account: Owner account cannot be removed",
      ),
    );
  });

  it("shows the busy message on AccessControlSheet when another change is running", async () => {
    const screen = renderSheet(
      <AccessControlSheet
        change="turn_off"
        hostName="devbox"
        effects={TURN_OFF_EFFECTS}
        onConfirm={BUSY_OUTCOME}
        onClose={NOOP}
      />,
    );

    await userEvent.click(screen.getByTestId("turn-off-access-control-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("turn-off-access-control-error").textContent).toBe(
        "Another change is still being saved. Try again.",
      ),
    );
  });

  it("keeps the password condition in the relay warning when a host password is configured", () => {
    const screen = renderSheet(
      <AccessControlSheet
        change="turn_on"
        hostName="devbox"
        effects={TURN_ON_BEHIND_PASSWORD_EFFECTS}
        onConfirm={BUSY_OUTCOME}
        onClose={NOOP}
      />,
    );

    expect(
      screen.getByText(
        "This device signs in as Mo. Relay connections will permanently require a password or invite.",
      ),
    ).toBeTruthy();
  });
});

describe("RelayTurnOffSheet", () => {
  const THIS_DEVICE_WARNING =
    "This device uses Relay and will disconnect right away. You'll need local or direct access to turn Relay back on.";

  it.each([
    {
      name: "only this device",
      effects: { disconnectsThisDevice: true, deviceCount: 1, sessions: [THIS_DEVICE] },
      warning: THIS_DEVICE_WARNING,
      intro: undefined,
      devices: ["Pixel 10This device · Relay"],
    },
    {
      name: "this device and others",
      effects: { disconnectsThisDevice: true, deviceCount: 2, sessions: [THIS_DEVICE, TABLET] },
      warning: THIS_DEVICE_WARNING,
      intro: "All listed devices will disconnect until you turn Relay back on.",
      devices: ["Pixel 10This device · Relay", "iPad ProRelay"],
    },
    {
      name: "only other devices",
      effects: TABLET_ONLY,
      warning: undefined,
      intro: "These devices will disconnect until you turn Relay back on.",
      devices: ["iPad ProRelay"],
    },
    {
      name: "one device it may not list",
      effects: { disconnectsThisDevice: false, deviceCount: 1, sessions: [] },
      warning: undefined,
      intro: "1 connected device will disconnect until you turn Relay back on.",
      devices: [],
    },
    {
      name: "more devices than the list has caught up with",
      effects: { disconnectsThisDevice: false, deviceCount: 2, sessions: [TABLET] },
      warning: undefined,
      intro: "2 connected devices will disconnect until you turn Relay back on.",
      devices: ["iPad ProRelay"],
    },
    {
      name: "devices it may not list",
      effects: { disconnectsThisDevice: false, deviceCount: 3, sessions: [] },
      warning: undefined,
      intro: "3 connected devices will disconnect until you turn Relay back on.",
      devices: [],
    },
  ])("says who disconnects: $name", ({ effects, warning, intro, devices }) => {
    const screen = renderSheet(
      <RelayTurnOffSheet
        hostName="devbox"
        effects={effects}
        onConfirm={BUSY_OUTCOME}
        onClose={NOOP}
      />,
    );
    const textOf = (testID: string) => screen.queryByTestId(testID)?.textContent;
    expect(textOf("turn-off-relay-this-device")).toBe(warning);
    expect(textOf("turn-off-relay-info")).toBe(intro);
    expect(screen.queryAllByTestId(/^connected-session-/).map((row) => row.textContent)).toEqual(
      devices,
    );
  });

  it("keeps naming the devices it asked about after they leave", () => {
    const sheet = (effects: RelayTurnOffEffects) => (
      <CoreRegistriesProvider>
        <RelayTurnOffSheet
          hostName="devbox"
          effects={effects}
          onConfirm={BUSY_OUTCOME}
          onClose={NOOP}
        />
      </CoreRegistriesProvider>
    );
    const screen = render(sheet(TABLET_ONLY));
    screen.rerender(sheet(NOBODY_LEFT));
    expect(screen.getByTestId("turn-off-relay-disconnects").textContent).toContain("iPad Pro");
  });

  it("says it is turning off, then why it could not", async () => {
    const pending = deferred<SheetOutcome>();
    const screen = renderSheet(
      <RelayTurnOffSheet
        hostName="devbox"
        effects={TABLET_ONLY}
        onConfirm={pending.confirm}
        onClose={NOOP}
      />,
    );
    const confirm = screen.getByTestId("turn-off-relay-confirm");
    expect(confirm.textContent).toBe("Turn off Relay");
    await userEvent.click(confirm);
    await waitFor(() => expect(confirm.textContent).toBe("Turning off..."));
    pending.resolve({ status: "failed", message: "Permission denied" });
    await waitFor(() =>
      expect(screen.getByTestId("turn-off-relay-error").textContent).toBe(
        "Couldn't turn off Relay: Permission denied",
      ),
    );
  });
});
