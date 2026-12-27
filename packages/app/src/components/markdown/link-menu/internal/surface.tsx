import { useCallback, useMemo, type ReactElement } from "react";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import type { LucideIcon } from "lucide-react-native";
import ArrowRightToLine from "lucide-react-native/icons/arrow-right-to-line";
import Copy from "lucide-react-native/icons/copy";
import ExternalLink from "lucide-react-native/icons/external-link";
import FileText from "lucide-react-native/icons/file-text";
import Globe from "lucide-react-native/icons/globe";
import {
  useAssistantFileLinkActions,
  useAssistantFileLinkEnvironment,
} from "@/assistant-file-links";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import { supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron } from "@/constants/platform";
import { useToast } from "@/contexts/toast-context";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { openExternalUrl } from "@/utils/open-external-url";
import { useWorkspaceFileActions, WorkspaceFileActionItems } from "@/workspace/file-actions";
import type { OpenedLink } from "./types";

const TEST_ID = "markdown-link-menu";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedFileText = withUnistyles(FileText);
const ThemedArrowRightToLine = withUnistyles(ArrowRightToLine);
const ThemedGlobe = withUnistyles(Globe);
const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedCopy = withUnistyles(Copy);

export function LinkMenuSurface({
  link,
  onDismissed,
}: {
  link: OpenedLink;
  onDismissed?: () => void;
}): ReactElement {
  return link.kind === "link" ? (
    <UrlLinkMenu link={link} onDismissed={onDismissed} />
  ) : (
    <PathLinkMenu link={link} onDismissed={onDismissed} />
  );
}

function UrlLinkMenu({
  link,
  onDismissed,
}: {
  link: Extract<OpenedLink, { kind: "link" }>;
  onDismissed?: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const toast = useToast();
  const { linkKind, url, workspace } = link;
  const openInWorkspaceBrowser = useMemo(() => {
    const targetWorkspace = workspace?.workspace;
    if (linkKind !== "web" || !getIsElectron() || !targetWorkspace) return null;
    return () =>
      openUrlInWorkspaceBrowser({
        serverId: targetWorkspace.serverId,
        workspaceId: targetWorkspace.workspaceId,
        url,
      });
  }, [linkKind, url, workspace]);
  const openLink = useCallback(() => {
    void openExternalUrl(url).catch((error) => {
      console.warn("[LinkMenu] Failed to open external URL", error);
      toast.error(t("workspace.linkActions.openFailed"));
    });
  }, [t, toast, url]);
  const copy = useCallback(() => {
    void Clipboard.setStringAsync(url).then(
      () => toast.copied(t("workspace.linkActions.linkCopiedLabel")),
      () => toast.error(t("workspace.tabs.toasts.copyFailed")),
    );
  }, [t, toast, url]);

  return (
    <ContextMenuContent testID={TEST_ID} sheetTitle={url} onDismissed={onDismissed}>
      {openInWorkspaceBrowser ? (
        <LinkItem
          icon={ThemedGlobe}
          onSelect={openInWorkspaceBrowser}
          testID={`${TEST_ID}-open-in-paseo`}
        >
          {t("workspace.linkActions.openInPaseo")}
        </LinkItem>
      ) : null}
      {linkKind === "internal" ? (
        <LinkItem icon={ThemedGlobe} onSelect={openLink} testID={`${TEST_ID}-open-in-paseo`}>
          {t("workspace.linkActions.openInPaseo")}
        </LinkItem>
      ) : (
        <LinkItem icon={ThemedExternalLink} onSelect={openLink} testID={`${TEST_ID}-open`}>
          {linkKind === "external-protocol"
            ? t("workspace.linkActions.openInExternalApp")
            : t("workspace.linkActions.openInDefaultBrowser")}
        </LinkItem>
      )}
      <LinkItem icon={ThemedCopy} onSelect={copy} testID={`${TEST_ID}-copy`}>
        {t("workspace.linkActions.copyLink")}
      </LinkItem>
    </ContextMenuContent>
  );
}

function PathLinkMenu({
  link,
  onDismissed,
}: {
  link: Extract<OpenedLink, { kind: "path" }>;
  onDismissed?: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const links = useAssistantFileLinkActions();
  const { onOpenWorkspaceFile } = useAssistantFileLinkEnvironment();
  const fileActions = useWorkspaceFileActions(link.workspace);
  const { source, lookup, inspection } = link;
  const shown = link.found ?? inspection.written;

  const actions = fileActions.actionsFor(shown.path, shown.kind).map(({ id }) => ({
    id,
    // Chosen before the host has answered, an action waits for the real path.
    run: () =>
      void lookup.then((found) => {
        if (!found) return inspection.reportNotFound();
        return fileActions
          .actionsFor(found.path, found.kind)
          .find((action) => action.id === id)
          ?.run();
      }),
  }));

  const open = useCallback(() => links.open(source, "preferred"), [links, source]);
  const openToSide = useCallback(() => links.open(source, "side"), [links, source]);
  const canOpen = shown.kind === "file" && Boolean(onOpenWorkspaceFile);

  return (
    <ContextMenuContent testID={TEST_ID} sheetTitle={shown.path} onDismissed={onDismissed}>
      {canOpen ? (
        <>
          <LinkItem icon={ThemedFileText} onSelect={open} testID={`${TEST_ID}-open`}>
            {t("workspace.fileActions.openFile")}
          </LinkItem>
          {supportsDesktopPaneSplits() && !isCompact ? (
            <LinkItem
              icon={ThemedArrowRightToLine}
              onSelect={openToSide}
              testID={`${TEST_ID}-open-to-side`}
            >
              {t("workspace.fileActions.openToSide")}
            </LinkItem>
          ) : null}
          <ContextMenuSeparator />
        </>
      ) : null}
      <WorkspaceFileActionItems
        actions={actions}
        revealTargetName={fileActions.revealTargetName}
        testIDBase={TEST_ID}
      />
    </ContextMenuContent>
  );
}

function LinkItem({
  icon: Icon,
  onSelect,
  testID,
  children,
}: {
  icon: ReturnType<typeof withUnistyles<LucideIcon, object>>;
  onSelect: () => void;
  testID: string;
  children: string;
}): ReactElement {
  const leading = useMemo(() => <Icon size={ICON_SIZE.sm} uniProps={mutedIconMapping} />, [Icon]);
  return (
    <ContextMenuItem leading={leading} onSelect={onSelect} testID={testID}>
      {children}
    </ContextMenuItem>
  );
}
