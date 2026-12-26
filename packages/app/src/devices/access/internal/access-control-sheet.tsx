import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Field } from "@/components/ui/form-field";
import { SignInStatusAlert } from "@/devices/access/sign-in-status-alert";
import { SessionCard, SessionRow, SessionsPending } from "@/devices/session-card";
import { StatusDot } from "@/components/ui/status-dot";
import type {
  AccessControlChange,
  AccessControlEffects,
  AccessControlSentence,
  StayingDevice,
} from "./access-control-effects";
import type { SheetOutcome } from "./change-lock";
import { ConfirmChangeSheet, SheetIntro } from "./confirm-change-sheet";

/** Under a long list of who stays, who is cut off would start below the fold on a phone. */
const TALL_SNAP_POINTS: string[] = ["92%"];
const ONLINE_DOT = <StatusDot tone="online" />;
const OFFLINE_DOT = <StatusDot tone="offline" />;

/** The first release that can open an invite. */
const INVITE_PASEO_VERSION = "0.23";

const CHANGES = {
  turn_on: {
    title: "devices.accessControl.turnOnTitle",
    confirm: "devices.accessControl.turnOn",
    confirming: "devices.accessControl.turningOn",
    asksForInvites: true,
    testID: "turn-on-access-control",
  },
  turn_off: {
    title: "devices.accessControl.turnOffTitle",
    confirm: "devices.accessControl.turnOff",
    confirming: "devices.accessControl.turningOff",
    asksForInvites: false,
    testID: "turn-off-access-control",
  },
  require_relay_invites: {
    title: "devices.accessControl.relayTitle",
    confirm: "devices.accessControl.relayConfirm",
    confirming: "devices.accessControl.relayConfirming",
    asksForInvites: true,
    testID: "require-relay-invites",
  },
} as const satisfies Record<AccessControlChange, object>;

const SENTENCES = {
  turn_on_signs_in: "devices.accessControl.intro.turnOnSignsIn",
  turn_on_signs_in_and_closes_relay: "devices.accessControl.intro.turnOnSignsInAndClosesRelay",
  turn_on_signs_in_and_closes_relay_behind_password:
    "devices.accessControl.intro.turnOnSignsInAndClosesRelayBehindPassword",
  turn_on_stays_signed_in: "devices.accessControl.intro.turnOnStaysSignedIn",
  turn_on_stays_signed_in_and_closes_relay:
    "devices.accessControl.intro.turnOnStaysSignedInAndClosesRelay",
  turn_on_stays_signed_in_and_closes_relay_behind_password:
    "devices.accessControl.intro.turnOnStaysSignedInAndClosesRelayBehindPassword",
  turn_off: "devices.accessControl.intro.turnOff",
  require_relay_invites_signs_in: "devices.accessControl.intro.relaySignsIn",
  require_relay_invites_stays_signed_in: "devices.accessControl.intro.relayStaysSignedIn",
} as const satisfies Record<AccessControlSentence, string>;

export interface AccessControlSheetProps {
  change: AccessControlChange;
  hostName: string;
  effects: AccessControlEffects;
  onConfirm: () => Promise<SheetOutcome>;
  onClose: () => void;
}

export function AccessControlSheet({
  change,
  hostName,
  effects: currentEffects,
  onConfirm,
  onClose,
}: AccessControlSheetProps) {
  const { t } = useTranslation();
  const copy = CHANGES[change];
  // Chosen once, so the sheet holds still when a device comes or goes.
  const [snapPoints] = useState(() =>
    needsTallSheet(currentEffects) ? TALL_SNAP_POINTS : undefined,
  );

  return (
    <ConfirmChangeSheet
      title={t(copy.title)}
      hostName={hostName}
      effects={currentEffects}
      confirmLabel={t(copy.confirm)}
      savingLabel={t(copy.confirming)}
      errorPrefix={t("devices.access.changeError")}
      busyMessage={t("devices.access.changeBusy")}
      snapPoints={snapPoints}
      testID={copy.testID}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      {(effects) => (
        <>
          <SheetIntro testID={`${copy.testID}-info`}>
            {t(SENTENCES[effects.sentence], { name: effects.accountName })}
          </SheetIntro>
          <Field
            label={t("devices.signIn.afterChange")}
            hint={
              copy.asksForInvites
                ? t("devices.accessControl.inviteVersion", { version: INVITE_PASEO_VERSION })
                : undefined
            }
            testID={`${copy.testID}-after-change`}
          >
            <SignInStatusAlert status={effects.signInAfter} />
          </Field>
          {effects.connections ? (
            <ConnectionFields connections={effects.connections} testID={copy.testID} />
          ) : null}
        </>
      )}
    </ConfirmChangeSheet>
  );
}

function needsTallSheet({ connections }: AccessControlEffects): boolean {
  if (!connections) return false;
  const { staysSignedIn, disconnects } = connections;
  const hasBothLists = staysSignedIn.length > 0 && disconnects.length > 0;
  return hasBothLists && staysSignedIn.length + disconnects.length > 2;
}

function ConnectionFields({
  connections: { clientsStatus, staysSignedIn, disconnects },
  testID,
}: {
  connections: NonNullable<AccessControlEffects["connections"]>;
  testID: string;
}) {
  const { t } = useTranslation();
  if (clientsStatus !== "ready") {
    return <SessionsPending status={clientsStatus} testID={`${testID}-clients-pending`} />;
  }
  return (
    <>
      {staysSignedIn.length > 0 ? (
        <Field label={t("devices.accessControl.staysSignedIn")}>
          <SettingsCard testID={`${testID}-stays`}>
            {staysSignedIn.map((device) =>
              device.kind === "signed_in" ? (
                <SignedInDeviceRow key={device.id} device={device} />
              ) : (
                <SessionRow
                  key={device.session.sessionId}
                  session={device.session}
                  hint={t("devices.accessControl.usesHostPassword")}
                />
              ),
            )}
          </SettingsCard>
        </Field>
      ) : null}
      {disconnects.length > 0 ? (
        <Field label={t("devices.password.disconnected")}>
          <SessionCard sessions={disconnects} testID={`${testID}-disconnects`} />
        </Field>
      ) : null}
    </>
  );
}

function SignedInDeviceRow({ device }: { device: Extract<StayingDevice, { kind: "signed_in" }> }) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      label={device.label}
      hint={t("devices.accessControl.signedInAs", { name: device.accountLabel })}
      leading={device.isOnline ? ONLINE_DOT : OFFLINE_DOT}
    />
  );
}
