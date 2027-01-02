import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { useToast } from "@/contexts/toast-api-context";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { confirmDialog } from "@/utils/confirm-dialog";
import { useWhere } from "./host-copy";
import {
  changePlugin,
  dismissFailedOperation,
  installPlugin,
  installSource,
  removePlugin,
  updatePlugins,
  type HostOutcome,
  type InstallHost,
  type PluginChange,
  type PluginInstall,
} from "./operations";
import { describeHostFailures, type HostCopy, type PluginHost } from "./plugin-hosts";

const CHANGE_FEEDBACK: Partial<Record<PluginChange, "reload" | "required" | "unrequired">> = {
  reload: "reload",
  require: "required",
  unrequire: "unrequired",
};

export interface PluginCommands {
  /** Installs a plugin that has a row, which shows how it goes. */
  install(plugin: PluginInstall, targets: readonly InstallHost[]): Promise<void>;
  /** Installs a typed source, which has no row. Resolves with how it ended on each host. */
  installSource(source: string, targets: readonly InstallHost[]): Promise<HostOutcome[]>;
  /** Says which hosts failed and why, for a failure that shows nowhere else. */
  reportFailures(outcomes: readonly HostOutcome[]): void;
  /** Brings each copy to its newer version. */
  update(copies: readonly HostCopy[]): void;
  /** Changes one plugin on the hosts these copies are on. Disabling a required one asks first. */
  change(change: PluginChange, copies: readonly HostCopy[]): void;
  /** Asks first. Resolves true once it is gone from every host asked for. */
  remove(copies: readonly HostCopy[]): Promise<boolean>;
}

function failuresOf(outcomes: readonly HostOutcome[]) {
  return outcomes.flatMap((outcome) => (outcome.status === "failed" ? [outcome] : []));
}

function pluginsOf(outcomes: readonly HostOutcome[]): PluginListItem[] {
  const plugins = outcomes.flatMap((outcome) =>
    outcome.status === "done" && outcome.plugin ? [outcome.plugin] : [],
  );
  return [...new Map(plugins.map((plugin) => [plugin.id, plugin])).values()];
}

/**
 * What the user can do to plugins, and what the app says afterwards. Installs and updates report a
 * failure on the plugin's row; the other changes have no place of their own, so theirs is a toast.
 * Enabling or disabling a plugin says nothing when it works: its page's switch or its row shows it.
 */
export function usePluginCommands(hosts: readonly PluginHost[]): PluginCommands {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const where = useWhere();
  return useMemo(() => {
    const access = {
      queryClient,
      getClient: (serverId: string) => getHostRuntimeStore().getClient(serverId),
    };
    // One toast shows at a time, so after a partial failure the failures are reported last.
    const done = (message: string) => toast.show(message, { variant: "success" });

    function reportFailures(outcomes: readonly HostOutcome[]) {
      const failures = failuresOf(outcomes);
      if (failures.length > 0) toast.error(describeHostFailures(failures, hosts));
    }

    function reportInstalled(outcomes: readonly HostOutcome[]) {
      const [plugin] = pluginsOf(outcomes);
      if (!plugin) return;
      const reached = hosts.filter((host) =>
        outcomes.some((outcome) => outcome.status === "done" && outcome.serverId === host.serverId),
      );
      const name = pluginDisplayName(plugin);
      if (hosts.length > 1)
        done(t("settings.plugins.gallery.hosts.installed", { name, where: where(reached) }));
      else done(t("settings.plugins.feedback.installed", { name }));
    }

    function reportUpdated(outcomes: readonly HostOutcome[]) {
      const plugins = pluginsOf(outcomes);
      if (plugins.length === 1)
        done(
          t("settings.plugins.gallery.update.updated", { name: pluginDisplayName(plugins[0]!) }),
        );
      if (plugins.length > 1)
        done(t("settings.plugins.gallery.update.updatedMany", { count: plugins.length }));
    }

    /** The daemon drops the required mark when it disables a plugin, so the user agrees to that. */
    async function confirmDisable(copies: readonly HostCopy[]): Promise<boolean> {
      const required = copies.filter((copy) => copy.plugin.required);
      const [first] = required;
      if (!first) return true;
      // macOS does not draw the title of a desktop dialog, so the message names the plugin too.
      const name = pluginDisplayName(first.plugin);
      const message =
        hosts.length === 1
          ? t("settings.plugins.disableRequiredMessage", { name })
          : t("settings.plugins.disableRequiredHostsMessage", {
              name,
              hosts: required.map((copy) => copy.host.label).join(", "),
            });
      return confirmDialog({
        title: t("settings.plugins.disableRequiredTitle", { name }),
        message,
        confirmLabel: t("settings.plugins.actions.disable"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
    }

    function removedFiles(copies: readonly HostCopy[]): string {
      // A plugin installed from a source has its download deleted; a local folder is kept.
      const local = copies.every((copy) => !copy.plugin.installation);
      if (hosts.length === 1)
        return t(
          local
            ? "settings.plugins.removeConfirmLocalMessage"
            : "settings.plugins.removeConfirmMessage",
        );
      return t(
        local
          ? "settings.plugins.gallery.hosts.uninstallLocalMessage"
          : "settings.plugins.gallery.hosts.uninstallMessage",
        { hosts: copies.map((copy) => copy.host.label).join(", ") },
      );
    }

    function removeMessage(copies: readonly HostCopy[]): string {
      const files = removedFiles(copies);
      const required = copies.find((copy) => copy.plugin.required);
      if (!required) return files;
      const name = pluginDisplayName(required.plugin);
      return `${files}\n\n${t("settings.plugins.removeRequiredNote", { name })}`;
    }

    return {
      async install(plugin, targets) {
        reportInstalled(await installPlugin(access, { plugin, hosts: targets }));
      },
      async installSource(source, targets) {
        const outcomes = await installSource(access, { source, hosts: targets });
        reportInstalled(outcomes);
        return outcomes;
      },
      reportFailures,
      update(copies) {
        const updates = hosts.map(({ serverId }) => ({
          serverId,
          proposals: copies.flatMap((copy) =>
            copy.host.serverId === serverId && copy.update?.proposal ? [copy.update.proposal] : [],
          ),
        }));
        void updatePlugins(
          access,
          updates.filter(({ proposals }) => proposals.length > 0),
        ).then(reportUpdated);
      },
      async change(change, copies) {
        const plugin = copies[0]?.plugin;
        if (!plugin) return;
        if (change === "disable" && !(await confirmDisable(copies))) return;
        const serverIds = copies.map((copy) => copy.host.serverId);
        const outcomes = await changePlugin(access, { pluginId: plugin.id, serverIds, change });
        const feedback = CHANGE_FEEDBACK[change];
        if (feedback && pluginsOf(outcomes).length > 0)
          done(t(`settings.plugins.feedback.${feedback}`, { name: pluginDisplayName(plugin) }));
        reportFailures(outcomes);
      },
      async remove(copies) {
        const plugin = copies[0]?.plugin;
        if (!plugin) return false;
        const name = pluginDisplayName(plugin);
        const confirmed = await confirmDialog({
          title: t("settings.plugins.removeConfirmTitle", { name }),
          message: removeMessage(copies),
          confirmLabel: t("settings.plugins.actions.remove"),
          cancelLabel: t("common.actions.cancel"),
          destructive: true,
        });
        if (!confirmed) return false;
        const outcomes = await removePlugin(access, {
          pluginId: plugin.id,
          serverIds: copies.map((copy) => copy.host.serverId),
        });
        const removed = outcomes.filter((outcome) => outcome.status === "done");
        for (const { serverId } of removed) {
          // A failed update or saved client approval belonged to this installation, not a later one.
          pluginExecutionApprovals.clearPlugin(serverId, plugin.id);
          dismissFailedOperation(serverId, plugin.id);
        }
        if (removed.length > 0) done(t("settings.plugins.feedback.remove", { name }));
        reportFailures(outcomes);
        return removed.length === copies.length;
      },
    };
  }, [hosts, queryClient, t, toast, where]);
}
