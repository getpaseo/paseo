import { useTranslation } from "react-i18next";
import type { LinkPressEvent } from "react-native-enriched-markdown";
import { buildInternalLinkRoute } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { matchCommandLink, type CommandHints } from "@/agent-commands";
import {
  useAssistantFileLinkActions,
  useAssistantFileLinkEnvironment,
  type AssistantFileLinkSource,
} from "@/assistant-file-links";
import { parseFileProtocolUrl } from "@/assistant-file-links/parse";
import { getIsElectron } from "@/constants/platform";
import { useOptionalToast } from "@/contexts/toast-context";
import { useForgeShorthand } from "@/git/forge-shorthand";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openExternalUrl } from "@/utils/open-external-url";
import type { LinkMenuSubject, LinkMenuWorkspace } from "./link-menu";
import { PENDING_MARKDOWN_LINK } from "./streaming";

// What a link in Markdown does: where pressing it leads and what its menu offers. Every Markdown
// surface, read-only or editable, follows the same rules.

export interface MarkdownLinks {
  press(link: LinkPressEvent): void;
  /** The link's menu, or null when it has none and the platform's own menu stays. */
  describe(link: LinkPressEvent): LinkMenuSubject | null;
}

/**
 * The `href` a web anchor draws for a link, which the browser follows on its own, as on a middle
 * click. Undefined leaves the link inert.
 */
export function resolveWebAnchorHref(rawHref: string | undefined): string | undefined {
  if (!rawHref) return undefined;
  if (parseFileProtocolUrl(rawHref) || /^[A-Za-z]:[\\/]/.test(rawHref)) {
    return rawHref;
  }
  const classified = classifyLink(rawHref);
  if (classified.kind === "block") {
    // Blocked schemes and unroutable paseo:// links become inert spans.
    // Non-URL strings (reason === "invalid") stay intact for relative/workspace file paths.
    return classified.reason === "invalid" ? rawHref : undefined;
  }
  if (classified.kind === "internal") {
    // On plain browser Web, rewrite navigable paseo:// links to their in-app route so
    // middle-click opens a new Paseo Web tab instead of launching Desktop. On Electron,
    // keep paseo:// so setWindowOpenHandler routes it through the desktop opener.
    if (getIsElectron()) return rawHref;
    return buildInternalLinkRoute(classified.target);
  }
  return rawHref;
}

export interface UseMarkdownLinksInput {
  /** Only absolute `https://` links open; nothing reads the host. */
  httpsOnly: boolean;
  /** A link still being written is inert. */
  streaming: boolean;
  /** Recognize workspace forge references such as `#123` in text. */
  forgeShorthand: boolean;
  commandHints: CommandHints | null;
  linkSource(url: string, sourceType: LinkPressEvent["sourceType"]): AssistantFileLinkSource;
}

type ReadMarkdownLink =
  | { kind: "web"; url: string }
  | { kind: "command"; command: string }
  | { kind: "source"; source: AssistantFileLinkSource }
  | { kind: "inert" };

export function useMarkdownLinks({
  httpsOnly,
  streaming,
  forgeShorthand,
  commandHints,
  linkSource,
}: UseMarkdownLinksInput): MarkdownLinks {
  const environment = useAssistantFileLinkEnvironment();
  const actions = useAssistantFileLinkActions();
  const workspaceForgeShorthand = useForgeShorthand();
  const activeForgeShorthand = forgeShorthand ? workspaceForgeShorthand : null;
  const { t } = useTranslation();
  const toast = useOptionalToast();

  // What a link is, for pressing it and for its menu alike.
  const read = useStableEvent(({ url, sourceType }: LinkPressEvent): ReadMarkdownLink => {
    if (streaming && url === PENDING_MARKDOWN_LINK) return { kind: "inert" };
    const command = commandHints && matchCommandLink(url, sourceType, commandHints.names);
    if (command) return { kind: "command", command };
    if (sourceType === "text") {
      const forgeUrl = activeForgeShorthand?.resolve(url);
      if (forgeUrl) return { kind: "web", url: forgeUrl };
    }
    if (httpsOnly) {
      // The parser still autolinks bare http, www and email text; only https links open.
      const safe = pluginOverviewUrl(url);
      if (!safe) return { kind: "inert" };
      return { kind: "web", url: safe };
    }
    return { kind: "source", source: linkSource(url, sourceType) };
  });

  const press = useStableEvent((event: LinkPressEvent) => {
    const link = read(event);
    if (link.kind === "web") {
      void openExternalUrl(link.url).catch((error) => {
        console.warn("[MarkdownRenderer] Failed to open external URL", error);
        toast?.error(t("workspace.linkActions.openFailed"));
      });
    } else if (link.kind === "command") {
      commandHints?.insert(link.command);
    } else if (link.kind === "source") {
      actions.open(link.source, "preferred");
    }
  });

  const describe = useStableEvent((pressed: LinkPressEvent): LinkMenuSubject | null => {
    const link = read(pressed);
    const linkWorkspace = resolveLinkMenuWorkspace({ environment, httpsOnly });
    const describeUrl = (url: string): LinkMenuSubject | null => {
      const classified = classifyLink(url);
      if (classified.kind === "block") return null;
      return {
        kind: "link",
        linkKind: classified.kind,
        url: classified.url,
        workspace: linkWorkspace,
      };
    };
    if (link.kind === "web") return describeUrl(link.url);
    if (link.kind !== "source") return null;
    const inspection = actions.inspect(link.source);
    if (inspection?.kind === "url") return describeUrl(inspection.url);
    if (!inspection || !linkWorkspace) return null;
    return { kind: "path", source: link.source, inspection, workspace: linkWorkspace };
  });

  return { press, describe };
}

interface LinkMenuWorkspaceInput {
  environment: ReturnType<typeof useAssistantFileLinkEnvironment>;
  /** Only absolute `https://` links open, so no link has a workspace. */
  httpsOnly: boolean;
}

function resolveLinkMenuWorkspace({
  environment,
  httpsOnly,
}: LinkMenuWorkspaceInput): LinkMenuWorkspace | null {
  if (httpsOnly || !environment.workspaceRoot) return null;
  if (environment.workspace) {
    return { workspace: environment.workspace, workspaceRoot: environment.workspaceRoot };
  }
  if (!environment.serverId) return null;
  return {
    workspace: null,
    serverId: environment.serverId,
    workspaceRoot: environment.workspaceRoot,
  };
}
