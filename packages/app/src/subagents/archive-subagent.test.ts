import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { ja } from "@/i18n/resources/ja";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import {
  requestArchiveSubagent,
  resolveArchiveSubagentDialog,
  type ArchiveSubagentDeps,
  type ResolveArchiveSubagentDialogInput,
} from "./archive-subagent";

interface RecordedArchive {
  serverId: string;
  agentId: string;
}

interface FakeArchiveSubagentEnv {
  deps: ArchiveSubagentDeps;
  recordedArchives: RecordedArchive[];
  recordedConfirmInputs: ConfirmDialogInput[];
  recordedErrors: unknown[];
  setSubagent(id: string, snapshot: ResolveArchiveSubagentDialogInput | undefined): void;
}

function createFakeEnv(
  options: {
    confirmResult?: boolean;
    initialSubagents?: Array<{ id: string; snapshot: ResolveArchiveSubagentDialogInput }>;
  } = {},
): FakeArchiveSubagentEnv {
  const subagents = new Map<string, ResolveArchiveSubagentDialogInput | undefined>();
  for (const entry of options.initialSubagents ?? []) {
    subagents.set(entry.id, entry.snapshot);
  }
  const recordedArchives: RecordedArchive[] = [];
  const recordedConfirmInputs: ConfirmDialogInput[] = [];
  const recordedErrors: unknown[] = [];

  return {
    recordedArchives,
    recordedConfirmInputs,
    recordedErrors,
    setSubagent(id, snapshot) {
      subagents.set(id, snapshot);
    },
    deps: {
      getSubagent: (id) => subagents.get(id),
      confirm: async (dialog) => {
        recordedConfirmInputs.push(dialog);
        return options.confirmResult ?? false;
      },
      archiveAgent: async (input) => {
        recordedArchives.push(input);
      },
      reportError: (error) => {
        recordedErrors.push(error);
      },
    },
  };
}

describe("resolveArchiveSubagentDialog", () => {
  it("uses running copy for running subagents", () => {
    expect(
      resolveArchiveSubagentDialog({
        title: "Review branch",
        status: "running",
      }),
    ).toEqual({
      title: "Archive running subagent?",
      message:
        "Review branch is still running. Archiving it will stop the subagent and remove it from the track.",
      confirmLabel: "Archive",
      cancelLabel: "Cancel",
      destructive: true,
    });
  });

  it("does not use running copy for initializing subagents", () => {
    expect(
      resolveArchiveSubagentDialog({
        title: "Starting child",
        status: "initializing",
      }),
    ).toEqual({
      title: "Archive subagent?",
      message: "Remove Starting child from the track. The subagent will be archived.",
      confirmLabel: "Archive",
      cancelLabel: "Cancel",
      destructive: true,
    });
  });

  it("uses idle copy for non-running subagents", () => {
    expect(
      resolveArchiveSubagentDialog({
        title: "Review branch",
        status: "idle",
      }),
    ).toEqual({
      title: "Archive subagent?",
      message: "Remove Review branch from the track. The subagent will be archived.",
      confirmLabel: "Archive",
      cancelLabel: "Cancel",
      destructive: true,
    });
  });

  it("falls back to this subagent when the title is not displayable", () => {
    expect(
      resolveArchiveSubagentDialog({
        title: "New Agent",
        status: null,
      }),
    ).toEqual({
      title: "Archive subagent?",
      message: "Remove this subagent from the track. The subagent will be archived.",
      confirmLabel: "Archive",
      cancelLabel: "Cancel",
      destructive: true,
    });
  });

  it("localizes archive confirmation dialogs when the active language is not English", async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage("ja");

      expect(
        resolveArchiveSubagentDialog({
          title: "Reviewer",
          status: "idle",
        }),
      ).toEqual({
        title: ja.subagents.archiveTitle,
        message: ja.subagents.archiveMessage.replace("{{label}}", "Reviewer"),
        confirmLabel: ja.subagents.archiveConfirm,
        cancelLabel: ja.common.actions.cancel,
        destructive: true,
      });

      expect(
        resolveArchiveSubagentDialog({
          title: "New Agent",
          status: "running",
        }),
      ).toEqual({
        title: ja.subagents.archiveRunningTitle,
        message: ja.subagents.archiveRunningMessage.replace(
          "{{label}}",
          ja.subagents.archiveFallback,
        ),
        confirmLabel: ja.subagents.archiveConfirm,
        cancelLabel: ja.common.actions.cancel,
        destructive: true,
      });

      expect(
        resolveArchiveSubagentDialog({
          title: "Watcher",
          status: "idle",
          backgroundWork: { count: 1, runningCount: 0 },
        }),
      ).toEqual({
        title: ja.subagents.archiveTitle,
        message: ja.subagents.archiveBackgroundMessage.replace("{{label}}", "Watcher"),
        confirmLabel: ja.subagents.archiveConfirm,
        cancelLabel: ja.common.actions.cancel,
        destructive: true,
      });
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
});

describe("requestArchiveSubagent", () => {
  it("archives the subagent with the server id when the user confirms", async () => {
    const env = createFakeEnv({
      confirmResult: true,
      initialSubagents: [
        {
          id: "child-agent",
          snapshot: { title: "Review branch", status: "running" },
        },
      ],
    });

    await requestArchiveSubagent({ serverId: "server-1", subagentId: "child-agent" }, env.deps);

    expect(env.recordedArchives).toEqual([{ serverId: "server-1", agentId: "child-agent" }]);
  });

  it("does not archive the subagent when the user cancels", async () => {
    const env = createFakeEnv({
      confirmResult: false,
      initialSubagents: [
        {
          id: "child-agent",
          snapshot: { title: "Review branch", status: "idle" },
        },
      ],
    });

    await requestArchiveSubagent({ serverId: "server-1", subagentId: "child-agent" }, env.deps);

    expect(env.recordedArchives).toEqual([]);
  });

  it("asks for confirmation using the resolved dialog for the subagent", async () => {
    const env = createFakeEnv({
      confirmResult: false,
      initialSubagents: [
        {
          id: "child-agent",
          snapshot: { title: "Review branch", status: "running" },
        },
      ],
    });

    await requestArchiveSubagent({ serverId: "server-1", subagentId: "child-agent" }, env.deps);

    expect(env.recordedConfirmInputs).toEqual([
      resolveArchiveSubagentDialog({ title: "Review branch", status: "running" }),
    ]);
  });

  it("asks with the missing-subagent dialog when the snapshot is unknown", async () => {
    const env = createFakeEnv({ confirmResult: false });

    await requestArchiveSubagent({ serverId: "server-1", subagentId: "missing" }, env.deps);

    expect(env.recordedConfirmInputs).toEqual([
      resolveArchiveSubagentDialog({ title: undefined, status: undefined }),
    ]);
    expect(env.recordedArchives).toEqual([]);
  });

  it("reports archive errors after the user confirms", async () => {
    const env = createFakeEnv({
      confirmResult: true,
      initialSubagents: [
        {
          id: "child-agent",
          snapshot: { title: "Review branch", status: "running" },
        },
      ],
    });
    const error = new Error("daemon offline");
    env.deps.archiveAgent = async () => {
      throw error;
    };

    await expect(
      requestArchiveSubagent({ serverId: "server-1", subagentId: "child-agent" }, env.deps),
    ).resolves.toBeUndefined();
    expect(env.recordedErrors).toEqual([error]);
  });
});

it("warns before archiving an idle subagent with live background work", async () => {
  const env = createFakeEnv({
    initialSubagents: [
      {
        id: "child",
        snapshot: { title: "Review branch", status: "idle", backgroundWork: { count: 1 } },
      },
    ],
  });
  await requestArchiveSubagent({ serverId: "server-1", subagentId: "child" }, env.deps);
  expect(env.recordedConfirmInputs[0]).toMatchObject({
    title: "Archive running subagent?",
    message: expect.stringContaining("will stop"),
  });
});

it("warns that archiving an idle subagent stops its passive background work", async () => {
  const env = createFakeEnv({
    initialSubagents: [
      {
        id: "child",
        snapshot: {
          title: "Check relay",
          status: "idle",
          backgroundWork: { count: 1, runningCount: 0 },
        },
      },
    ],
  });
  await requestArchiveSubagent({ serverId: "server-1", subagentId: "child" }, env.deps);
  expect(env.recordedConfirmInputs[0]).toMatchObject({
    title: "Archive subagent?",
    message: "Archiving Check relay will stop its background work and remove it from the track.",
  });
});
