import { useMemo, useRef } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { ProjectIcon } from "@getpaseo/protocol/messages";
import { useHostQueries, useHostQuery } from "@/data/host-query";
import { useHostFeatureAvailabilityMap } from "@/runtime/host-features";
import { projectIconCache } from "@/projects/icon-cache";
import type { ProjectIconTarget } from "@/projects/icon-target";

/**
 * Daemons without custom-icon support only answer the legacy cwd lookup, which
 * still serves their automatically discovered icons.
 */
export function resolveProjectIconLookup(
  target: Pick<ProjectIconTarget, "projectId" | "iconWorkingDir">,
  supportsCustomIcons: boolean | null,
): { kind: "project"; projectId: string } | { kind: "legacy"; cwd: string } | null {
  if (supportsCustomIcons === null) return null;
  return supportsCustomIcons
    ? { kind: "project", projectId: target.projectId }
    : { kind: "legacy", cwd: target.iconWorkingDir };
}

function legacyIconQueryKey(serverId: string, cwd: string) {
  return ["projectIcon", serverId, "legacy", cwd] as const;
}

export function projectIconDataUri(icon: ProjectIcon | null): string | null {
  if (!icon) return null;
  return `data:${icon.mimeType};base64,${icon.data}`;
}

function useStableIconData(data: (string | null)[], signature: string): readonly (string | null)[] {
  const stableRef = useRef<{ signature: string; data: (string | null)[] } | null>(null);
  if (stableRef.current?.signature !== signature) {
    stableRef.current = { signature, data };
  }
  return stableRef.current.data;
}

export function useProjectIcon({ serverId, cwd }: { serverId: string; cwd: string }) {
  const query = useHostQuery({
    serverId,
    queryKey: legacyIconQueryKey(serverId, cwd),
    read: async (hostClient): Promise<ProjectIcon | null> => {
      const result = await hostClient.requestProjectIcon(cwd);
      return result.icon;
    },
    enabled: Boolean(cwd),
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    gcTime: 1000 * 60 * 60,
    refetchOnMount: false,
  });

  return {
    icon: query.data ?? null,
    isLoading: query.isLoading,
    isError: query.isError,
  };
}

function areIconMapsEqual(
  left: ReadonlyMap<string, string | null>,
  right: ReadonlyMap<string, string | null>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of right) {
    if (!left.has(key) || !Object.is(left.get(key), value)) {
      return false;
    }
  }
  return true;
}

/** A workspace with no project has no project icon. */
export function projectIconForViewKey(
  iconByProjectViewKey: ReadonlyMap<string, string | null>,
  projectViewKey: string | null,
): string | null {
  if (projectViewKey === null) {
    return null;
  }
  return iconByProjectViewKey.get(projectViewKey) ?? null;
}

export function stabilizeProjectIconMap(
  previous: Map<string, string | null> | null,
  next: Map<string, string | null>,
): Map<string, string | null> {
  if (previous && areIconMapsEqual(previous, next)) {
    return previous;
  }
  return next;
}

export function useProjectIcons(input: {
  projects: readonly ProjectIconTarget[];
  queryClient?: QueryClient;
}): Map<string, string | null> {
  const previousResultRef = useRef<Map<string, string | null> | null>(null);
  const serverIds = useMemo(
    () => [...new Set(input.projects.map((project) => project.serverId))],
    [input.projects],
  );
  const supportsCustomIcons = useHostFeatureAvailabilityMap(serverIds, "projectCustomIcon");
  const requests = useMemo(() => {
    const unique = new Map<string, ProjectIconTarget>();
    for (const project of input.projects) {
      if (!project.serverId || !project.projectId || !project.iconWorkingDir.trim()) continue;
      unique.set(`${project.serverId}:${project.projectId}`, project);
    }
    return Array.from(unique.values());
  }, [input.projects]);

  const queries = useHostQueries<ProjectIcon | null, string | null>(
    requests.map((request) => ({
      ...projectIconCache.query(request, supportsCustomIcons.get(request.serverId) ?? null),
      select: projectIconDataUri,
    })),
    input.queryClient,
  );

  const signature = queries.map((query) => query.data ?? "").join("\u0000");
  const data = useStableIconData(
    queries.map((query) => query.data ?? null),
    signature,
  );

  return useMemo(() => {
    const byTarget = new Map<string, string | null>();
    requests.forEach((request, index) => {
      byTarget.set(`${request.serverId}:${request.projectId}`, data[index] ?? null);
    });

    const byProject = new Map<string, string | null>();
    for (const project of input.projects) {
      byProject.set(
        project.projectViewKey,
        byTarget.get(`${project.serverId}:${project.projectId}`) ?? null,
      );
    }
    const stabilized = stabilizeProjectIconMap(previousResultRef.current, byProject);
    previousResultRef.current = stabilized;
    return stabilized;
  }, [data, input.projects, requests]);
}
