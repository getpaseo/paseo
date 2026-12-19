import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { CodeBlock } from "~/components/code-block";
import {
  AndroidIcon,
  AppleIcon,
  LinuxIcon,
  TerminalIcon,
  testFlightBetaUrl,
  thanksPageHref,
  WindowsIcon,
} from "~/downloads";
import { useLocale, useLocalizePath } from "~/i18n";
import {
  NIGHTLY_ISSUE_URL,
  nightlyChangesUrl,
  nightlyDownloadUrls,
  type NightlyRelease,
} from "~/nightly-release";

export interface DownloadSearch {
  channel?: "nightly";
}

const STABLE_SEARCH: DownloadSearch = {};
const NIGHTLY_SEARCH: DownloadSearch = { channel: "nightly" };

/**
 * Each Nightly platform offers its own newest build, because a platform whose
 * build failed (or is still awaiting review) keeps the previous one.
 */
export function NightlyDownloadContent({ nightly }: { nightly: NightlyRelease }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const urls = nightlyDownloadUrls(nightly);
  const pill = (fileUrl: string | null, label: string) =>
    fileUrl ? <DownloadPill href={thanksPageHref(fileUrl, locale)} label={label} /> : null;
  const unavailable = (
    <span className="text-sm text-muted-foreground">{t("download.nightlyUnavailable")}</span>
  );

  return (
    <>
      <div className="mb-10 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div>
          <h1 className="text-3xl md:text-4xl font-semibold tracking-tight mb-2">
            {t("download.title")}
          </h1>
          <p className="text-muted-foreground">v{nightly.newest}</p>
        </div>
        <ChannelSwitch onNightly />
      </div>

      <NightlyNotice version={nightly.newest} />

      {/* Desktop */}
      <section className="rounded-xl border border-border bg-card/40 p-6 md:p-8 mb-6">
        <div className="flex items-start justify-between mb-8">
          <div>
            <h2 className="text-2xl font-semibold">{t("download.desktop")}</h2>
            <p className="text-sm text-muted-foreground mt-1">{t("download.desktopDescription")}</p>
          </div>
          <MonitorIcon className="h-5 w-5 text-muted-foreground mt-1.5" />
        </div>

        <div className="divide-y divide-border">
          <PlatformRow icon={AppleIcon} label="macOS" version={nightly.macos}>
            {nightly.macos ? (
              <div className="flex flex-col items-start gap-2 sm:items-end">
                <PillGroup>
                  {pill(urls.macAppleSilicon, "Apple Silicon")}
                  {pill(urls.macIntel, "Intel")}
                </PillGroup>
                <span className="text-xs text-muted-foreground">
                  {t("download.macRequirement")}
                </span>
              </div>
            ) : (
              unavailable
            )}
          </PlatformRow>

          <PlatformRow icon={WindowsIcon} label="Windows" version={nightly.windows}>
            {nightly.windows ? (
              <PillGroup>
                {pill(urls.windowsExeX64, "Intel / x64")}
                {pill(urls.windowsExeArm64, "ARM64")}
              </PillGroup>
            ) : (
              unavailable
            )}
          </PlatformRow>

          <PlatformRow icon={LinuxIcon} label="Linux" version={nightly.linux}>
            {nightly.linux ? (
              <PillGroup>
                {pill(urls.linuxAppImage, "AppImage")}
                {pill(urls.linuxDeb, "DEB")}
                {pill(urls.linuxRpm, "RPM")}
              </PillGroup>
            ) : (
              unavailable
            )}
          </PlatformRow>
        </div>
      </section>

      {/* Mobile */}
      <section className="rounded-xl border border-border bg-card/40 p-6 md:p-8 mb-6">
        <div className="flex items-center justify-between mb-8">
          <h2 className="text-2xl font-semibold">{t("download.mobile")}</h2>
          <PhoneIcon className="h-5 w-5 text-muted-foreground" />
        </div>

        <div className="divide-y divide-border">
          <PlatformRow icon={AndroidIcon} label="Android" version={nightly.android}>
            {nightly.android ? (
              <div className="flex flex-col items-start gap-2 sm:items-end">
                <PillGroup>{pill(urls.androidApk, "APK")}</PillGroup>
                <span className="text-xs text-muted-foreground sm:text-right">
                  {t("download.nightlyAndroidNote")}
                </span>
              </div>
            ) : (
              unavailable
            )}
          </PlatformRow>

          <PlatformRow icon={AppleIcon} label="iOS" version={nightly.ios}>
            {nightly.ios ? (
              <div className="flex flex-col items-start gap-2 sm:items-end">
                <PillGroup>
                  <DownloadPill href={testFlightBetaUrl} label="TestFlight" external />
                </PillGroup>
                <span className="text-xs text-muted-foreground sm:text-right">
                  {t("download.nightlyIosNote")}
                </span>
              </div>
            ) : (
              unavailable
            )}
          </PlatformRow>
        </div>
      </section>

      {/* Server */}
      <section className="rounded-xl border border-border bg-card/40 p-6 md:p-8">
        <div className="flex items-start justify-between mb-8">
          <div>
            <h2 className="text-2xl font-semibold">{t("download.server")}</h2>
            <p className="text-sm text-muted-foreground mt-1">{t("download.serverDescription")}</p>
          </div>
          <TerminalIcon className="h-5 w-5 text-muted-foreground mt-1.5" />
        </div>

        <div className="divide-y divide-border">
          <PlatformRow icon={TerminalIcon} label="npm" version={nightly.npm}>
            {nightly.npm ? (
              <CodeBlock size="sm">npm install -g @getpaseo/cli@nightly && paseo</CodeBlock>
            ) : (
              unavailable
            )}
          </PlatformRow>
        </div>
      </section>
    </>
  );
}

export function ChannelSwitch({ onNightly }: { onNightly: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      aria-label={t("download.releaseChannel")}
      className="inline-flex items-center gap-1 rounded-full border border-border bg-card/60 p-1"
    >
      <ChannelOption label={t("download.stable")} active={!onNightly} search={STABLE_SEARCH} />
      <ChannelOption label={t("download.nightly")} active={onNightly} search={NIGHTLY_SEARCH} />
    </div>
  );
}

function ChannelOption({
  label,
  active,
  search,
}: {
  label: string;
  active: boolean;
  search: DownloadSearch;
}) {
  const localize = useLocalizePath();
  return (
    <Link
      to={localize("/download")}
      search={search}
      replace
      resetScroll={false}
      aria-current={active ? "true" : undefined}
      className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${
        active
          ? "bg-foreground text-background"
          : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
      }`}
    >
      {label}
    </Link>
  );
}

const NIGHTLY_SETTINGS_COMPONENTS = { setting: <span className="text-foreground" /> };
const NOTICE_LINK_CLASS =
  "underline underline-offset-4 decoration-border hover:text-foreground hover:decoration-current transition-colors";

function NightlyNotice({ version }: { version: string }) {
  const { t } = useTranslation();
  return (
    <div className="mb-6 rounded-xl border border-primary/25 bg-primary/5 p-5 md:px-8 md:py-6">
      <p className="text-sm">{t("download.nightlyWarning")}</p>
      <p className="mt-1.5 text-sm text-muted-foreground">
        <Trans i18nKey="download.nightlySettings" components={NIGHTLY_SETTINGS_COMPONENTS} />
      </p>
      <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
        <a
          href={NIGHTLY_ISSUE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={NOTICE_LINK_CLASS}
        >
          {t("download.reportIssue")}
        </a>
        <a
          href={nightlyChangesUrl(version)}
          target="_blank"
          rel="noopener noreferrer"
          className={NOTICE_LINK_CLASS}
        >
          {t("download.viewChanges")}
        </a>
      </p>
    </div>
  );
}

export function PlatformRow({
  icon: Icon,
  label,
  version,
  children,
}: {
  icon: (props: React.SVGProps<SVGSVGElement>) => ReactNode;
  label: string;
  /** Shown when the row's build differs from the page's, as Nightly platforms can. */
  version?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 py-5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-center gap-3">
        <Icon className="h-5 w-5 text-foreground" />
        <span className="font-medium">{label}</span>
        {version && <span className="text-xs text-muted-foreground">v{version}</span>}
      </div>
      {children}
    </div>
  );
}

export function PillGroup({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}

export function DownloadPill({
  href,
  label,
  external,
}: {
  href: string;
  label: string;
  external?: boolean;
}) {
  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className="inline-flex items-center justify-center rounded-full bg-foreground px-4 py-1.5 text-sm font-medium text-background hover:bg-foreground/85 transition-colors"
    >
      {label}
      {external && (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="ml-1.5 h-3 w-3"
          aria-hidden="true"
        >
          <path d="M7 17L17 7" />
          <path d="M7 7h10v10" />
        </svg>
      )}
    </a>
  );
}

export function MonitorIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </svg>
  );
}

export function PhoneIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
      <path d="M12 18h.01" />
    </svg>
  );
}
