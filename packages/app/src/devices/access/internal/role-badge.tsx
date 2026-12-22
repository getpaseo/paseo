import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/ui/status-badge";
import type { AccountRole } from "./model";

export function RoleBadge({ role }: { role: AccountRole }) {
  const { t } = useTranslation();
  const label =
    role === "owner" ? t("devices.access.roleOwner") : t("devices.access.roleCollaborator");
  return <StatusBadge label={label} variant="muted" size="xs" />;
}
