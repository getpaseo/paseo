import { useCallback } from "react";
import { Pressable, ScrollView, View } from "react-native";
import {
  usePaseo,
  useProjects,
  useWorkspace,
  useWorkspaces,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  ContextMenu,
  DropdownMenu,
  Icon,
  useToast,
  type MenuEntry,
} from "@getpaseo/plugin/client/ui";
import { Heading, ProjectHeading, WorkspaceRow } from "./rows";

const QUICK_LABELS = ["Inbox", "Later"] as const;

const rowContainerStyle = {
  flexDirection: "row",
  alignItems: "center",
} as const;

const rowBodyStyle = {
  flex: 1,
  minWidth: 0,
} as const;

const menuButtonStyle = {
  width: 28,
  height: 28,
  alignItems: "center",
  justifyContent: "center",
  marginRight: 4,
} as const;

function WorkspaceMenuRow({
  reference,
  view,
}: {
  reference: WorkspaceRef;
  view: PluginSidebarViewProps;
}) {
  const workspace = useWorkspace(reference);
  const paseo = usePaseo();
  const toast = useToast();
  const title = workspace ? (workspace.title ?? workspace.name) : "";
  const getItems = useCallback((): readonly MenuEntry[] => {
    if (!workspace) return [];
    return [
      {
        kind: "item",
        id: "pin",
        title: workspace.pinnedAt ? "Unpin" : "Pin",
        icon: "Pin",
        checked: Boolean(workspace.pinnedAt),
        onPress: async () => {
          await paseo.workspaces.ref(reference).setPinned(!workspace.pinnedAt);
          toast.show(workspace.pinnedAt ? `Unpinned "${title}"` : `Pinned "${title}"`, {
            variant: "success",
          });
        },
      },
      {
        kind: "menu",
        id: "labels",
        title: "Labels",
        icon: "Tag",
        items: QUICK_LABELS.map((label) => {
          const assigned = workspace.labels.includes(label);
          return {
            kind: "item",
            id: `label-${label}`,
            title: label,
            checked: assigned,
            onPress: async () => {
              await paseo.workspaces.ref(reference).setLabel(label, { assigned: !assigned });
              toast.show(assigned ? `Removed "${label}"` : `Added "${label}"`, {
                variant: "success",
              });
            },
          };
        }),
      },
      { kind: "separator", id: "sep-danger" },
      {
        kind: "item",
        id: "archive",
        title: "Archive",
        icon: "Archive",
        tone: "danger",
        onPress: async () => {
          const result = await paseo.workspaces.ref(reference).archive();
          if (result.archivedAt) {
            toast.show(`Archived "${title}"`);
          } else {
            toast.error(result.error ?? `Could not archive "${title}"`);
          }
        },
      },
    ];
  }, [paseo, reference, title, toast, workspace]);

  if (!workspace) return null;
  if (typeof ContextMenu !== "function" || typeof DropdownMenu !== "function") {
    return <WorkspaceRow reference={reference} view={view} />;
  }

  return (
    <ContextMenu title={title} items={getItems}>
      <View style={rowContainerStyle}>
        <View style={rowBodyStyle}>
          <WorkspaceRow reference={reference} view={view} />
        </View>
        <DropdownMenu title={title} items={getItems}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Actions for ${title}`}
            style={menuButtonStyle}
          >
            <Icon name="Ellipsis" size={14} color={view.theme.colors.foregroundMuted} />
          </Pressable>
        </DropdownMenu>
      </View>
    </ContextMenu>
  );
}

function Project({ reference, view }: { reference: ProjectRef; view: PluginSidebarViewProps }) {
  const workspaces = useWorkspaces({
    where: (item) => item.project?.key === reference.key && !item.pinnedAt,
    orderBy: "name",
  });
  return (
    <View>
      <ProjectHeading reference={reference} view={view} />
      {workspaces.map((workspace) => (
        <WorkspaceMenuRow key={workspace.key} reference={workspace} view={view} />
      ))}
    </View>
  );
}

export function Workspaces(view: PluginSidebarViewProps) {
  const projects = useProjects({ orderBy: "displayName" });
  const pinned = useWorkspaces({ where: (item) => !!item.pinnedAt, orderBy: "name" });
  return (
    <ScrollView>
      {pinned.length ? <Heading title="Pinned" view={view} /> : null}
      {pinned.map((reference) => (
        <WorkspaceMenuRow key={reference.key} reference={reference} view={view} />
      ))}
      {projects.map((reference) => (
        <Project key={reference.key} reference={reference} view={view} />
      ))}
    </ScrollView>
  );
}
