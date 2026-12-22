import { buildSettingsHostSectionRoute, buildSettingsSectionRoute } from "@/utils/host-routes";
import { matchesRevealPage, requestSettingsReveal, type SettingsRevealPage } from "./reveal";
import type { SettingsSearchItem } from "./search";

type SettingsPageRoute =
  | ReturnType<typeof buildSettingsSectionRoute>
  | ReturnType<typeof buildSettingsHostSectionRoute>;

function resolveRevealPage(
  page: SettingsSearchItem["page"],
  serverId: string | null,
): SettingsRevealPage | null {
  if (page.scope === "app") return { scope: "app", section: page.section };
  if (serverId === null) return null;
  return { scope: "host", section: page.section, serverId };
}

export function openSettingsSearchItem(
  item: SettingsSearchItem,
  serverId: string | null,
  navigate: (route: SettingsPageRoute) => void,
  currentPage: SettingsRevealPage | null = null,
): void {
  const { page, revealMatch, expandGroupId } = item;
  const revealPage = resolveRevealPage(page, serverId);
  if (revealPage === null) {
    requestSettingsReveal(null);
    return;
  }
  requestSettingsReveal(
    revealMatch === null ? null : { page: revealPage, match: revealMatch, expandGroupId },
  );
  // Skip replacing the current route so the mounted reveal scope does not unmount and cancel its own request.
  if (currentPage !== null && matchesRevealPage(revealPage, currentPage)) return;
  if (revealPage.scope === "app") {
    navigate(buildSettingsSectionRoute(revealPage.section));
  } else {
    navigate(buildSettingsHostSectionRoute(revealPage.serverId, revealPage.section));
  }
}
