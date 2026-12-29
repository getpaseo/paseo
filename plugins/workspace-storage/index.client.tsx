import { useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import {
  SettingsSection,
  SettingsCard,
  SettingsAction,
  SettingsRow,
} from "@getpaseo/plugin/client/ui";
import { useState, useEffect, useRef, useCallback } from "react";
import { list, measure, reclaim } from "./shared/contracts.js";

import type { RpcOutput } from "@getpaseo/plugin";
type Row = RpcOutput<typeof list>[number] & {
  usage?: RpcOutput<typeof measure>;
  notice?: string;
  error?: string;
};
function size(bytes: number) {
  if (bytes < 1048576) return Math.ceil(bytes / 1024) + " KiB";
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + " MiB";
  return (bytes / 1073741824).toFixed(1) + " GiB";
}
function WorktreeRow({
  row,
  confirm,
  pending,
  remove,
  setConfirm,
}: {
  row: Row;
  confirm: string | null;
  pending: boolean;
  remove: (row: Row) => Promise<void>;
  setConfirm: (id: string | null) => void;
}) {
  const select = useCallback(() => {
    if (confirm === row.id) void remove(row);
    else setConfirm(row.id);
  }, [confirm, row, remove, setConfirm]);
  const cancel = useCallback(() => setConfirm(null), [setConfirm]);
  return (
    <SettingsCard>
      <SettingsRow
        label={row.name}
        hint={[
          row.root,
          row.notice,
          row.activity && "Last active " + new Date(row.activity).toLocaleString(),
          row.busy && "Active",
          row.reviewOnly && "No open workspace · review only",
          row.usage && size(row.usage.bytes) + " estimated on disk",
          row.usage?.folders.map((f) => f.name + " · " + size(f.bytes)).join(", "),
        ]
          .filter(Boolean)
          .join("\n")}
        error={row.error}
      />
      {row.usage?.identity && (
        <SettingsAction
          label={row.root + "/node_modules"}
          hint={
            confirm === row.id
              ? "Remove installed dependencies? You will need to reinstall them."
              : size(row.usage.dependencies) + " installed dependencies"
          }
          actionLabel={confirm === row.id ? "Confirm removal" : "Review cleanup"}
          disabled={pending}
          onPress={select}
        />
      )}
      {confirm === row.id && (
        <SettingsAction label="Keep dependencies" actionLabel="Cancel" onPress={cancel} />
      )}
    </SettingsCard>
  );
}
function Storage() {
  const inventory = useRpc(list);
  const inspect = useRpc(measure);
  const clean = useRpc(reclaim);
  const [rows, setRows] = useState<Row[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const scan = useCallback(async () => {
    setPending(true);
    setConfirm(null);
    setMessage("");
    try {
      const trees = await inventory({});
      if (!mounted.current) return;
      setRows(trees);
      for (const tree of trees) {
        if (!mounted.current) return;
        let update: Partial<Row>;
        try {
          update = { usage: await inspect({ id: tree.id }) };
        } catch (error) {
          update = { error: String(error) };
        }
        if (!mounted.current) return;
        setRows((old) => old.map((r) => (r.id === tree.id ? { ...r, ...update } : r)));
      }
      setMessage(trees.length ? "Scan complete" : "No open managed worktrees");
    } catch (error) {
      if (mounted.current) setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (mounted.current) setPending(false);
    }
  }, [inventory, inspect]);
  const remove = useCallback(
    async (row: Row) => {
      const identity = row.usage?.identity;
      if (!identity) return;
      setConfirm(null);
      setPending(true);
      try {
        const result = await clean({ id: row.id, identity });
        if (!mounted.current) return;
        setMessage(
          result.removed
            ? "Dependencies removed. Reinstall with the project’s package manager before resuming work."
            : "Some files were retained. Review the directory.",
        );
        setRows((old) =>
          old.map((r) =>
            r.id === row.id
              ? { ...r, usage: undefined, error: undefined, notice: "Rescan to update usage." }
              : r,
          ),
        );
      } catch (error) {
        if (!mounted.current) return;
        setRows((old) =>
          old.map((r) =>
            r.id === row.id
              ? { ...r, error: error instanceof Error ? error.message : String(error) }
              : r,
          ),
        );
      } finally {
        if (mounted.current) setPending(false);
      }
    },
    [clean],
  );
  return (
    <SettingsSection title="Storage">
      <SettingsCard>
        <SettingsAction
          label="Worktree disk usage"
          hint={[message, "Dependency cleanup is available on Linux hosts."]
            .filter(Boolean)
            .join(" ")}
          actionLabel={pending ? "Working…" : "Scan"}
          disabled={pending}
          onPress={scan}
        />
      </SettingsCard>
      {[...rows]
        .sort((a, b) => (pending ? 0 : (b.usage?.bytes ?? 0) - (a.usage?.bytes ?? 0)))
        .map((row) => (
          <WorktreeRow
            key={row.id}
            row={row}
            confirm={confirm}
            pending={pending}
            remove={remove}
            setConfirm={setConfirm}
          />
        ))}
    </SettingsSection>
  );
}
export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "storage",
    title: "Storage",
    icon: "HardDrive",
    Component: Storage,
  });
  client.addCommandCenterItem({
    id: "storage",
    title: "Manage workspace storage",
    icon: "HardDrive",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("storage");
    },
  });
  return () => {};
}
