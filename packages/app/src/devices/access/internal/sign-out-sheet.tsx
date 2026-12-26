import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Field } from "@/components/ui/form-field";
import { SignInStatusAlert } from "@/devices/access/sign-in-status-alert";
import { formatDurationLabel, formatTransportLabel } from "@/devices/device-display";
import { SessionsPending } from "@/devices/session-card";
import { StatusDot } from "@/devices/status-dot";
import type { SheetOutcome } from "./change-lock";
import { ConfirmChangeSheet, SheetIntro } from "./confirm-change-sheet";
import type { DevicePresence } from "./model";
import type { LockedOutDevice, SignOutEffects } from "./sign-out-effects";

const COPY = {
  device: {
    title: "devices.access.signOutTitle",
    confirm: "devices.access.signOut",
    refused: "devices.access.revokeDeviceMessage",
    testID: "sign-out-device",
  },
  person: {
    title: "devices.access.removeTitle",
    confirm: "devices.access.remove",
    refused: "devices.access.revokeAccountMessage",
    testID: "remove-person",
  },
} as const;

const DOTS = {
  online: <StatusDot tone="online" />,
  offline: <StatusDot tone="offline" />,
  unknown: <StatusDot tone="unknown" />,
} as const satisfies Record<DevicePresence, unknown>;

/** Confirms signing out one device, or removing a person and with them all their devices. */
export function SignOutSheet({
  target,
  name,
  hostName,
  effects: currentEffects,
  nowMs,
  onConfirm,
  onClose,
}: {
  target: keyof typeof COPY;
  name: string;
  hostName: string;
  effects: SignOutEffects;
  nowMs: number;
  onConfirm: () => Promise<SheetOutcome>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { title, confirm, refused, testID } = COPY[target];
  return (
    <ConfirmChangeSheet
      title={t(title, { name })}
      hostName={hostName}
      effects={currentEffects}
      confirmLabel={t(confirm)}
      confirmVariant="destructive"
      busyMessage={t("devices.access.changeBusy")}
      testID={testID}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      {(effects) =>
        effects.kind === "refused" ? (
          <SheetIntro testID={`${testID}-info`}>
            {effects.passwordStillAdmits
              ? `${t(refused)} ${t("devices.access.revokePasswordNote")}`
              : t(refused)}
          </SheetIntro>
        ) : (
          <>
            <Field label={t("devices.signIn.toConnectAgain")} testID={`${testID}-to-connect-again`}>
              <SignInStatusAlert status={effects.signInAfter} />
            </Field>
            {effects.connectionsStatus === "ready" ? (
              <LockedOutDevices devices={effects.lockedOut} nowMs={nowMs} testID={testID} />
            ) : (
              <SessionsPending
                status={effects.connectionsStatus}
                testID={`${testID}-clients-pending`}
              />
            )}
          </>
        )
      }
    </ConfirmChangeSheet>
  );
}

function LockedOutDevices({
  devices,
  nowMs,
  testID,
}: {
  devices: readonly LockedOutDevice[];
  nowMs: number;
  testID: string;
}) {
  const { t } = useTranslation();
  if (devices.length === 0) return null;
  return (
    <Field label={t("devices.password.disconnected")}>
      <SettingsCard testID={`${testID}-disconnects`}>
        {devices.map(({ credentialId, label, lastUsedAt, presence, transport }) => (
          <SettingsRow
            key={credentialId}
            label={label}
            hint={
              transport
                ? formatTransportLabel(transport, null, t)
                : (formatDurationLabel(lastUsedAt, nowMs, t) ?? undefined)
            }
            leading={DOTS[presence]}
            testID={`${testID}-disconnects-${credentialId}`}
          />
        ))}
      </SettingsCard>
    </Field>
  );
}
