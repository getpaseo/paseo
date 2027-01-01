import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import FileText from "lucide-react-native/icons/file-text";
import Power from "lucide-react-native/icons/power";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import ShieldCheck from "lucide-react-native/icons/shield-check";
import ShieldOff from "lucide-react-native/icons/shield-off";
import Trash2 from "lucide-react-native/icons/trash";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useToast } from "@/contexts/toast-api-context";
import {
  pluginExecutionApprovals,
  usePluginExecutionDecision,
  type PluginExecutionDecision,
} from "@/plugins/execution-approval";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { useHostFeature } from "@/runtime/host-features";
import type { PluginChange, PluginOperationKind } from "./operations";

const ThemedPower = withUnistyles(Power);
const ThemedRotate = withUnistyles(RotateCw);
const ThemedShieldAlert = withUnistyles(ShieldAlert);
const ThemedShieldCheck = withUnistyles(ShieldCheck);
const ThemedShieldOff = withUnistyles(ShieldOff);
const ThemedLogs = withUnistyles(FileText);
const ThemedTrash = withUnistyles(Trash2);
const powerIcon = <ThemedPower size={14} uniProps={mutedIconColorMapping} />;
const reloadIcon = <ThemedRotate size={14} uniProps={mutedIconColorMapping} />;
const requiredIcon = <ThemedShieldAlert size={14} uniProps={mutedIconColorMapping} />;
const shieldAllowIcon = <ThemedShieldCheck size={14} uniProps={mutedIconColorMapping} />;
const shieldBlockIcon = <ThemedShieldOff size={14} uniProps={mutedIconColorMapping} />;
const logsIcon = <ThemedLogs size={14} uniProps={mutedIconColorMapping} />;
const removeIcon = <ThemedTrash size={14} uniProps={mutedIconColorMapping} />;

export type InstalledAction = "logs" | "reload" | "required" | "clientExecution" | "uninstall";

/**
 * What this account can do to a plugin on one host. The items draw from this list, so a menu that
 * would be empty can be left out.
 */
export function useInstalledActions(
  serverId: string,
  plugin: PluginListItem | undefined,
  canManage: boolean,
): readonly InstalledAction[] {
  // COMPAT(pluginLogs): added in v0.4.0, remove gate after 2027-08-16.
  const logsSupported = useHostFeature(serverId, "pluginLogs");
  // COMPAT(pluginRequired): added in v0.20.4, remove gate after 2027-06-09.
  const requiredSupported = useHostFeature(serverId, "pluginRequired");
  const decision = usePluginExecutionDecision(serverId, plugin?.id ?? "");
  const actions: InstalledAction[] = [];
  if (!plugin) return actions;
  if (canManage && logsSupported) actions.push("logs");
  if (canManage) actions.push("reload");
  if (canManage && requiredSupported) actions.push("required");
  // This app's own choice to run the plugin's code, so it takes no right to manage the host.
  if (decision !== null) actions.push("clientExecution");
  if (canManage) actions.push("uninstall");
  return actions;
}

/** Turns one plugin off or on. `onChange` asks before it disables a required one. */
function PowerItem({
  plugin,
  pendingAction,
  onChange,
}: {
  plugin: PluginListItem;
  pendingAction?: PluginOperationKind;
  onChange(change: PluginChange): void;
}) {
  const { t } = useTranslation();
  const { enabled } = plugin;
  const toggle = useCallback(() => onChange(enabled ? "disable" : "enable"), [enabled, onChange]);
  return (
    <DropdownMenuItem
      leading={powerIcon}
      onSelect={toggle}
      disabled={pendingAction !== undefined}
      status={pendingAction === "enable" || pendingAction === "disable" ? "pending" : "idle"}
      pendingLabel={t(
        enabled ? "settings.plugins.actions.disabling" : "settings.plugins.actions.enabling",
      )}
    >
      {t(enabled ? "settings.plugins.actions.disable" : "settings.plugins.actions.enable")}
    </DropdownMenuItem>
  );
}

function RequiredItem({
  plugin,
  pendingAction,
  onChange,
}: {
  plugin: PluginListItem;
  pendingAction?: PluginOperationKind;
  onChange(change: PluginChange): void;
}) {
  const { t } = useTranslation();
  const required = plugin.required === true;
  const toggle = useCallback(
    () => onChange(required ? "unrequire" : "require"),
    [onChange, required],
  );
  return (
    <DropdownMenuItem
      leading={requiredIcon}
      onSelect={toggle}
      disabled={pendingAction !== undefined || (!required && plugin.status !== "running")}
      status={pendingAction === "require" || pendingAction === "unrequire" ? "pending" : "idle"}
      pendingLabel={t("settings.plugins.required.saving")}
      description={required ? undefined : t("settings.plugins.required.description")}
      testID={`plugin-required-${plugin.id}`}
    >
      {t(required ? "settings.plugins.required.unmark" : "settings.plugins.required.mark")}
    </DropdownMenuItem>
  );
}

function ClientExecutionItem({ serverId, plugin }: { serverId: string; plugin: PluginListItem }) {
  const { t } = useTranslation();
  const toast = useToast();
  const approved = usePluginExecutionDecision(serverId, plugin.id) === "approved";
  const toggle = useCallback(() => {
    const next: PluginExecutionDecision = approved ? "declined" : "approved";
    pluginExecutionApprovals.setDecision(serverId, plugin.id, next);
    const message = approved
      ? "settings.plugins.clientExecution.blockedToast"
      : "settings.plugins.clientExecution.allowedToast";
    toast.show(t(message, { name: pluginDisplayName(plugin) }), { variant: "success" });
  }, [approved, plugin, serverId, t, toast]);
  return (
    <DropdownMenuItem leading={approved ? shieldBlockIcon : shieldAllowIcon} onSelect={toggle}>
      {approved
        ? t("settings.plugins.clientExecution.blockAction")
        : t("settings.plugins.clientExecution.allowAction")}
    </DropdownMenuItem>
  );
}

/** The shared items, short of `uninstall`, which each menu puts last. */
export function InstalledPluginItems({
  serverId,
  plugin,
  actions,
  togglesPlugin = false,
  pendingAction,
  onChange,
  onOpenLogs,
}: {
  serverId: string;
  plugin: PluginListItem;
  actions: readonly InstalledAction[];
  /** Leads with Enable or Disable. */
  togglesPlugin?: boolean;
  pendingAction?: PluginOperationKind;
  onChange(change: PluginChange): void;
  /** The caller draws the logs, because the menu closes. */
  onOpenLogs(): void;
}) {
  const { t } = useTranslation();
  const reload = useCallback(() => onChange("reload"), [onChange]);
  return (
    <>
      {togglesPlugin ? (
        <PowerItem plugin={plugin} pendingAction={pendingAction} onChange={onChange} />
      ) : null}
      {actions.includes("logs") ? (
        <DropdownMenuItem leading={logsIcon} onSelect={onOpenLogs}>
          {t("settings.plugins.logs.action")}
        </DropdownMenuItem>
      ) : null}
      {actions.includes("reload") ? (
        <DropdownMenuItem
          leading={reloadIcon}
          onSelect={reload}
          disabled={!plugin.enabled || pendingAction !== undefined}
          status={pendingAction === "reload" ? "pending" : "idle"}
          pendingLabel={t("settings.plugins.actions.reloading")}
        >
          {t("settings.plugins.actions.reload")}
        </DropdownMenuItem>
      ) : null}
      {actions.includes("required") ? (
        <RequiredItem plugin={plugin} pendingAction={pendingAction} onChange={onChange} />
      ) : null}
      {actions.includes("clientExecution") ? (
        <ClientExecutionItem serverId={serverId} plugin={plugin} />
      ) : null}
    </>
  );
}

/** Asks before it uninstalls, so it looks like any other action. */
export function UninstallItem({
  pendingAction,
  onSelect,
}: {
  pendingAction?: PluginOperationKind;
  onSelect(): void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenuItem
      leading={removeIcon}
      onSelect={onSelect}
      disabled={pendingAction !== undefined}
      status={pendingAction === "remove" ? "pending" : "idle"}
      pendingLabel={t("settings.plugins.actions.removing")}
    >
      {t("settings.plugins.actions.remove")}
    </DropdownMenuItem>
  );
}
