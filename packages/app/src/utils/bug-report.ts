import { resolveAppVersion } from "@/utils/app-version";
import { openExternalUrl } from "@/utils/open-external-url";

const BUG_REPORT_FORM = "https://github.com/getpaseo/paseo/issues/new";

/**
 * The bug report form, with the version field filled in so a Nightly or a Stable build names
 * itself. Field ids come from .github/ISSUE_TEMPLATE/bug-report.yml.
 */
export function buildBugReportUrl(appVersion: string | null): string {
  const url = new URL(BUG_REPORT_FORM);
  url.searchParams.set("template", "bug-report.yml");
  if (appVersion) {
    url.searchParams.set("paseo-version", appVersion);
  }
  return url.toString();
}

export function openBugReport(): void {
  void openExternalUrl(buildBugReportUrl(resolveAppVersion()));
}
