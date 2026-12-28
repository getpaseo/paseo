import { create } from "zustand";
import { z } from "zod";
import {
  createLocalProjectLinksStorage,
  type LocalProjectLinksStorage,
} from "./local-project-links-storage";
import {
  findLocalProjectLink,
  isValidLocalProjectLink,
  projectLinkPlacementKey,
  sameLocalProjectLinkIdentity,
  type LocalProjectLink,
  type LocalProjectLinkIdentity,
  type ProjectLinkPlacement,
  type ProjectLinkPlacementRef,
} from "./local-project-links";

const LOCAL_PROJECT_LINKS_STORAGE_KEY = "local-project-links";

const ProjectLinkPlacementRefSchema = z.strictObject({
  serverId: z.string().trim().min(1),
  // Project IDs can be retained legacy remote/path-shaped values, so whitespace is significant.
  projectId: z
    .string()
    .min(1)
    .refine((projectId) => projectId.trim().length > 0),
});

const LocalProjectLinkIdentitySchema = z.strictObject({
  repository: z.string().trim().min(1),
  subdirectory: z.string(),
});

export const LocalProjectLinksPersistedStateSchema = z.strictObject({
  links: z.array(
    z.strictObject({
      id: z.string().trim().min(1),
      members: z.array(ProjectLinkPlacementRefSchema).min(2),
      identity: LocalProjectLinkIdentitySchema,
    }),
  ),
});

interface LocalProjectLinksStoreState {
  links: LocalProjectLink[];
  linkProjects: (input: {
    members: ProjectLinkPlacementRef[];
    identity: LocalProjectLinkIdentity;
    placements: readonly ProjectLinkPlacement[];
  }) => Promise<void>;
  unlinkProject: (placement: ProjectLinkPlacementRef) => Promise<void>;
}

export function createLocalProjectLinkId(): string {
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function linkLocalProjects(input: {
  links: readonly LocalProjectLink[];
  members: readonly ProjectLinkPlacementRef[];
  identity: LocalProjectLinkIdentity;
  id?: string;
}): LocalProjectLink[] {
  const members = normalizeMembers(input.members);
  if (members.length < 2 || !hasDistinctServers(members)) return [...input.links];

  const overlappingLinks = input.links.filter((link) =>
    members.some((member) => findLocalProjectLink([link], member) !== null),
  );
  if (
    overlappingLinks.some((link) => !sameLocalProjectLinkIdentity(link.identity, input.identity))
  ) {
    return [...input.links];
  }

  const mergedMembers = normalizeMembers([
    ...members,
    ...overlappingLinks.flatMap((link) => link.members),
  ]);
  if (!hasDistinctServers(mergedMembers)) return [...input.links];

  return [
    ...input.links.filter((link) => !overlappingLinks.includes(link)),
    {
      // Keep the existing view key when adding another host to a link so sidebar ordering and
      // collapse state do not jump. A true group merge deterministically keeps the first link.
      id: input.id ?? overlappingLinks[0]?.id ?? createLocalProjectLinkId(),
      members: mergedMembers,
      identity: { ...input.identity },
    },
  ];
}

function findSatisfiedLocalProjectLink(input: {
  links: readonly LocalProjectLink[];
  members: readonly ProjectLinkPlacementRef[];
  identity: LocalProjectLinkIdentity;
}): LocalProjectLink | null {
  const members = normalizeMembers(input.members);
  if (members.length < 2 || !hasDistinctServers(members)) return null;
  return (
    input.links.find(
      (link) =>
        sameLocalProjectLinkIdentity(link.identity, input.identity) &&
        members.every((member) => findLocalProjectLink([link], member) !== null),
    ) ?? null
  );
}

export function unlinkLocalProject(input: {
  links: readonly LocalProjectLink[];
  placement: ProjectLinkPlacementRef;
}): LocalProjectLink[] {
  const placementKey = projectLinkPlacementKey(input.placement);
  return input.links.flatMap((link) => {
    const members = link.members.filter(
      (member) => projectLinkPlacementKey(member) !== placementKey,
    );
    return members.length >= 2 ? [{ ...link, members }] : [];
  });
}

const LocalProjectLinksEnvelopeSchema = z.strictObject({
  state: LocalProjectLinksPersistedStateSchema,
  version: z.number().int().nonnegative().optional(),
});

function readProjectLinks(saved: string | null): LocalProjectLink[] {
  if (saved === null) return [];
  try {
    const parsed = LocalProjectLinksEnvelopeSchema.parse(JSON.parse(saved));
    return parsed.version === undefined || parsed.version === 0 ? parsed.state.links : [];
  } catch {
    return [];
  }
}

export function createLocalProjectLinksStore(storage: LocalProjectLinksStorage) {
  let pending = Promise.resolve();
  const enqueue = (operation: () => Promise<void>) => {
    const next = pending.then(operation);
    pending = next.catch(() => undefined);
    return next;
  };
  const updateLinks = (update: (links: readonly LocalProjectLink[]) => LocalProjectLink[]) =>
    enqueue(async () => {
      const saved = await storage.update((current) => {
        const links = update(readProjectLinks(current));
        const state = LocalProjectLinksPersistedStateSchema.parse({ links });
        return JSON.stringify({ state, version: 0 });
      });
      // A rejected save leaves the last known links visible and can be retried.
      store.setState({ links: readProjectLinks(saved) });
    });

  const store = create<LocalProjectLinksStoreState>()(() => ({
    links: [],
    linkProjects: (input) =>
      updateLinks((links) => {
        const nextLinks = linkLocalProjects({ ...input, links });
        const linked = findSatisfiedLocalProjectLink({ ...input, links: nextLinks });
        const placementsByKey = new Map(
          input.placements.map((placement) => [projectLinkPlacementKey(placement), placement]),
        );
        // Another window may have added a member that the suggestion did not include.
        // Verify the entire resulting link against current Git facts before saving.
        if (!linked || !isValidLocalProjectLink(linked, placementsByKey)) {
          throw new Error("The selected projects can no longer be linked.");
        }
        return nextLinks;
      }),
    unlinkProject: (placement) => updateLinks((links) => unlinkLocalProject({ links, placement })),
  }));

  // Read the current value when notified. A queued event can describe a write that
  // this window has already superseded.
  const refresh = () => {
    void enqueue(async () => {
      store.setState({ links: readProjectLinks(await storage.read()) });
    }).catch(() => undefined);
  };
  storage.subscribe?.(refresh);
  refresh();
  return store;
}

export const useLocalProjectLinksStore = createLocalProjectLinksStore(
  createLocalProjectLinksStorage(LOCAL_PROJECT_LINKS_STORAGE_KEY),
);

function normalizeMembers(members: readonly ProjectLinkPlacementRef[]): ProjectLinkPlacementRef[] {
  const seen = new Set<string>();
  const normalized: ProjectLinkPlacementRef[] = [];
  for (const member of members) {
    const serverId = member.serverId.trim();
    const projectId = member.projectId;
    if (!serverId || !projectId.trim()) continue;
    const normalizedMember = { serverId, projectId };
    const key = projectLinkPlacementKey(normalizedMember);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(normalizedMember);
  }
  return normalized;
}

function hasDistinctServers(members: readonly ProjectLinkPlacementRef[]): boolean {
  return new Set(members.map((member) => member.serverId)).size === members.length;
}
