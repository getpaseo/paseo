import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { failuresIn, runOnHost, usePluginRun } from "./operations";
import type { PluginOperationKind, PluginRun, PluginRunSubjects } from "./operations";
import { describeHostFailures, type PluginAcrossHosts } from "./plugin-hosts";
import type { PluginGallery } from "./use-plugin-gallery";

/** "on mac-mini" or "on 3 hosts": the end of every phrase that says where something happens. */
export function useWhere() {
  const { t } = useTranslation();
  return useCallback(
    (hosts: readonly { label: string }[]) =>
      hosts.length === 1
        ? t("settings.plugins.gallery.hosts.onHost", { host: hosts[0]!.label })
        : t("settings.plugins.gallery.hosts.onHosts", { count: hosts.length }),
    [t],
  );
}

const CHANGE_LABELS = {
  install: "settings.plugins.gallery.actions.installing",
  update: "settings.plugins.gallery.actions.updating",
  enable: "settings.plugins.actions.enabling",
  disable: "settings.plugins.actions.disabling",
  reload: "settings.plugins.actions.reloading",
  require: "settings.plugins.required.saving",
  unrequire: "settings.plugins.required.saving",
  remove: "settings.plugins.actions.removing",
} as const satisfies Record<PluginOperationKind, string>;

/** "Updating…": what is happening to a plugin on one host. */
export function useChangeLabel() {
  const { t } = useTranslation();
  return useCallback((change: PluginOperationKind) => t(CHANGE_LABELS[change]), [t]);
}

/** "Installing 2 of 3" while a plugin is changing on several hosts, "Installing…" on one. */
export function useProgressLabel() {
  const { t } = useTranslation();
  const changeLabel = useChangeLabel();
  return useCallback(
    (progress: PluginRun["progress"]): string | undefined => {
      if (!progress) return undefined;
      const { kind, done, total } = progress;
      const step = { step: Math.min(done + 1, total), total };
      if (kind === "install" && total > 1)
        return t("settings.plugins.gallery.hosts.installingStep", step);
      if (kind === "update" && total > 1)
        return t("settings.plugins.gallery.hosts.updatingStep", step);
      if (kind === "install" || kind === "update" || kind === "remove") return changeLabel(kind);
      return undefined;
    },
    [changeLabel, t],
  );
}

export interface PluginActivity {
  run: PluginRun;
  /** What the plugin's control says while it is being installed, updated or removed. */
  progress?: string;
  /** Why it could not be installed on the shown hosts that still lack it. */
  installError?: string;
  /** Why it could not be updated on the shown hosts that still have an older version. */
  updateError?: string;
}

/** What is happening to a plugin on the shown hosts, in words. */
export function usePluginActivity(
  gallery: PluginGallery,
  subjects: PluginRunSubjects,
  entry: PluginAcrossHosts | undefined,
): PluginActivity {
  const progressLabel = useProgressLabel();
  const everywhere = usePluginRun(subjects);
  const { hosts, scope, shown } = gallery;
  const run = scope.kind === "host" ? runOnHost(everywhere, scope.host.serverId) : everywhere;
  const has = (serverId: string) => entry?.copies.some((copy) => copy.host.serverId === serverId);
  const outdated = (serverId: string) =>
    entry?.outdated.some((copy) => copy.host.serverId === serverId);
  const describe = (failures: { serverId: string; error: string }[]) => {
    const current = failures.filter(({ serverId }) =>
      hosts.some((host) => host.serverId === serverId),
    );
    return current.length > 0 ? describeHostFailures(current, shown) : undefined;
  };
  return {
    run,
    progress: progressLabel(run.progress),
    installError: describe(failuresIn(run, "install").filter(({ serverId }) => !has(serverId))),
    updateError: describe(failuresIn(run, "update").filter(({ serverId }) => outdated(serverId))),
  };
}
