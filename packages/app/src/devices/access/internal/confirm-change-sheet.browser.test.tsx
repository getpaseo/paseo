import type { ReactNode } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { AccessControlEffects } from "./access-control-effects";
import { AccessControlSheet } from "./access-control-sheet";
import type { SheetOutcome } from "./change-lock";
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
