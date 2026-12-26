import type { LucideIcon } from "lucide-react-native";
import Lock from "lucide-react-native/icons/lock";
import LockOpen from "lucide-react-native/icons/lock-open";
import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";
import type { SignInStatus } from "@getpaseo/protocol/sign-in-status";

const STATUS_VIEW: Record<SignInStatus, { icon: LucideIcon; title: string; description: string }> =
  {
    not_required: {
      icon: LockOpen,
      title: "devices.signIn.notRequired",
      description: "devices.signIn.notRequiredHint",
    },
    not_required_on_direct: {
      icon: LockOpen,
      title: "devices.signIn.notRequiredOnDirect",
      description: "devices.signIn.notRequiredOnDirectHint",
    },
    invite_required: {
      icon: Lock,
      title: "devices.signIn.inviteRequired",
      description: "devices.signIn.inviteRequiredHint",
    },
    password_or_invite_required: {
      icon: Lock,
      title: "devices.signIn.passwordOrInviteRequired",
      description: "devices.signIn.passwordOrInviteRequiredHint",
    },
  };

export function SignInStatusAlert({ status }: { status: SignInStatus }) {
  const { t } = useTranslation();
  const { icon, title, description } = STATUS_VIEW[status];
  return (
    <Alert
      size="sm"
      icon={icon}
      title={t(title)}
      description={t(description)}
      testID="sign-in-status"
    />
  );
}
