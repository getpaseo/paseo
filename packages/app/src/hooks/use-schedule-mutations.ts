import { useCallback } from "react";
import type { SyncOptimisticHandle } from "@getpaseo/client";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type {
  CreateScheduleOptions,
  DaemonClient,
  UpdateScheduleOptions,
} from "@getpaseo/client/internal/daemon-client";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { hostSchedulesQueryKey } from "@/schedules/aggregated-schedules";
import {
  optimisticDeleteLiveHeartbeat,
  optimisticSetLiveHeartbeatStatus,
} from "@/schedules/live-heartbeats";
import { useSessionStore } from "@/stores/session-store";

export type CreateScheduleInput = Omit<CreateScheduleOptions, "requestId">;
export type UpdateScheduleInput = Omit<UpdateScheduleOptions, "requestId">;

export interface UseScheduleMutationsResult {
  createSchedule: (input: CreateScheduleInput) => Promise<void>;
  updateSchedule: (input: UpdateScheduleInput) => Promise<void>;
  pauseSchedule: (id: string) => Promise<void>;
  resumeSchedule: (id: string) => Promise<void>;
  deleteSchedule: (id: string) => Promise<void>;
  runScheduleNow: (id: string) => Promise<void>;
  isCreating: boolean;
  isUpdating: boolean;
  isPausing: boolean;
  isResuming: boolean;
  isDeleting: boolean;
  isRunningNow: boolean;
}

interface ScheduleListSnapshot {
  previous: ScheduleSummary[] | undefined;
  overlay: SyncOptimisticHandle | null;
}

function getClientForHost(
  getRuntimeClient: (serverId: string) => DaemonClient | null,
  serverId: string,
): DaemonClient | null {
  return (
    getRuntimeClient(serverId) ?? useSessionStore.getState().sessions[serverId]?.client ?? null
  );
}

function requireClient(
  getRuntimeClient: (serverId: string) => DaemonClient | null,
  serverId: string,
  unavailableMessage: string,
): DaemonClient {
  const client = getClientForHost(getRuntimeClient, serverId);
  if (!client) {
    throw new Error(unavailableMessage);
  }
  return client;
}

type ScheduleListEdit = (schedules: ScheduleSummary[], id: string) => ScheduleSummary[];
type LiveHeartbeatOverlayFactory = (client: DaemonClient, id: string) => SyncOptimisticHandle;

function withStatus(status: ScheduleSummary["status"]): ScheduleListEdit {
  return (schedules, id) => {
    const pausedAt = status === "paused" ? new Date().toISOString() : null;
    return schedules.map((schedule) =>
      schedule.id === id ? { ...schedule, status, pausedAt } : schedule,
    );
  };
}

const withoutSchedule: ScheduleListEdit = (schedules, id) =>
  schedules.filter((schedule) => schedule.id !== id);

/** Shows a change in one host's list and live heartbeats overlay before the host confirms it. */
function optimisticScheduleEdits(
  queryClient: QueryClient,
  getRuntimeClient: (serverId: string) => DaemonClient | null,
  serverId: string,
) {
  const queryKey = hostSchedulesQueryKey(serverId);
  return (edit: ScheduleListEdit, createOverlay: LiveHeartbeatOverlayFactory) => ({
    onMutate: async (id: string): Promise<ScheduleListSnapshot> => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<ScheduleSummary[]>(queryKey);
      queryClient.setQueryData<ScheduleSummary[]>(
        queryKey,
        (current) => current && edit(current, id),
      );
      const client = getClientForHost(getRuntimeClient, serverId);
      const overlay =
        client?.getLastServerInfoMessage()?.features?.liveHeartbeats === true
          ? createOverlay(client, id)
          : null;
      return { previous, overlay };
    },
    onSuccess: (_data: void, _id: string, context: ScheduleListSnapshot | undefined) => {
      context?.overlay?.commit();
    },
    onError: (_error: Error, _id: string, context: ScheduleListSnapshot | undefined) => {
      if (context) queryClient.setQueryData(queryKey, context.previous);
      context?.overlay?.rollback();
    },
  });
}

export function useScheduleMutations({
  serverId,
}: {
  serverId: string;
}): UseScheduleMutationsResult {
  const queryClient = useQueryClient();
  const runtime = useHostRuntimeStore();
  const { t } = useTranslation();

  const getRuntimeClient = useCallback((id: string) => runtime.getClient(id), [runtime]);

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: hostSchedulesQueryKey(serverId) });
  }, [queryClient, serverId]);

  const optimistically = optimisticScheduleEdits(queryClient, getRuntimeClient, serverId);

  const createMutation = useMutation({
    mutationFn: async (input: CreateScheduleInput): Promise<void> => {
      const client = requireClient(
        getRuntimeClient,
        serverId,
        t("common.errors.daemonClientUnavailable"),
      );
      const payload = await client.scheduleCreate(input);
      if (payload.error) {
        throw new Error(payload.error);
      }
    },
    onSettled: invalidate,
  });

  const updateMutation = useMutation({
    mutationFn: async (input: UpdateScheduleInput): Promise<void> => {
      const client = requireClient(
        getRuntimeClient,
        serverId,
        t("common.errors.daemonClientUnavailable"),
      );
      const payload = await client.scheduleUpdate(input);
      if (payload.error) {
        throw new Error(payload.error);
      }
    },
    onSettled: invalidate,
  });

  const pauseMutation = useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const client = requireClient(
        getRuntimeClient,
        serverId,
        t("common.errors.daemonClientUnavailable"),
      );
      const payload = await client.schedulePause({ id });
      if (payload.error) {
        throw new Error(payload.error);
      }
    },
    ...optimistically(withStatus("paused"), (client, id) =>
      optimisticSetLiveHeartbeatStatus(client, id, "paused"),
    ),
    onSettled: invalidate,
  });

  const resumeMutation = useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const client = requireClient(
        getRuntimeClient,
        serverId,
        t("common.errors.daemonClientUnavailable"),
      );
      const payload = await client.scheduleResume({ id });
      if (payload.error) {
        throw new Error(payload.error);
      }
    },
    ...optimistically(withStatus("active"), (client, id) =>
      optimisticSetLiveHeartbeatStatus(client, id, "active"),
    ),
    onSettled: invalidate,
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const client = requireClient(
        getRuntimeClient,
        serverId,
        t("common.errors.daemonClientUnavailable"),
      );
      const payload = await client.scheduleDelete({ id });
      if (payload.error) {
        throw new Error(payload.error);
      }
    },
    ...optimistically(withoutSchedule, (client, id) => optimisticDeleteLiveHeartbeat(client, id)),
    onSettled: invalidate,
  });

  const runNowMutation = useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const client = requireClient(
        getRuntimeClient,
        serverId,
        t("common.errors.daemonClientUnavailable"),
      );
      const payload = await client.scheduleRunOnce({ id });
      if (payload.error) {
        throw new Error(payload.error);
      }
    },
    onSettled: invalidate,
  });

  const createSchedule = useCallback(
    async (input: CreateScheduleInput): Promise<void> => {
      await createMutation.mutateAsync(input);
    },
    [createMutation],
  );

  const updateSchedule = useCallback(
    async (input: UpdateScheduleInput): Promise<void> => {
      await updateMutation.mutateAsync(input);
    },
    [updateMutation],
  );

  const pauseSchedule = useCallback(
    async (id: string): Promise<void> => {
      await pauseMutation.mutateAsync(id);
    },
    [pauseMutation],
  );

  const resumeSchedule = useCallback(
    async (id: string): Promise<void> => {
      await resumeMutation.mutateAsync(id);
    },
    [resumeMutation],
  );

  const deleteSchedule = useCallback(
    async (id: string): Promise<void> => {
      await deleteMutation.mutateAsync(id);
    },
    [deleteMutation],
  );

  const runScheduleNow = useCallback(
    async (id: string): Promise<void> => {
      await runNowMutation.mutateAsync(id);
    },
    [runNowMutation],
  );

  return {
    createSchedule,
    updateSchedule,
    pauseSchedule,
    resumeSchedule,
    deleteSchedule,
    runScheduleNow,
    isCreating: createMutation.isPending,
    isUpdating: updateMutation.isPending,
    isPausing: pauseMutation.isPending,
    isResuming: resumeMutation.isPending,
    isDeleting: deleteMutation.isPending,
    isRunningNow: runNowMutation.isPending,
  };
}
