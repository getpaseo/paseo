import { createFileRoute, Link } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { changelogLink } from "~/changelog";
import { CodeBlock } from "~/components/code-block";
import {
  ChannelSwitch,
  DownloadPill,
  type DownloadSearch,
  MonitorIcon,
  NativeDesktopSection,
  NightlyDownloadContent,
  PhoneIcon,
  PillGroup,
  PlatformRow,
} from "~/components/download-sections";
import { SiteShell } from "~/components/site-shell";
import {
  AndroidIcon,
  AppleIcon,
  appStoreUrl,
  downloadUrls,
  GlobeIcon,
  LinuxIcon,
  playStoreUrl,
  TerminalIcon,
  thanksPageHref,
  webAppUrl,
  WindowsIcon,
} from "~/downloads";
import { getTranslator, routeLocale, useLocale } from "~/i18n";
import { pageMeta } from "~/meta";
import { useNightlyRelease, useRelease } from "~/routes/__root";
import "~/styles.css";

export const Route = createFileRoute("/{-$locale}/download")({
  validateSearch: (search: Record<string, unknown>): DownloadSearch =>
    search.channel === "nightly" ? { channel: "nightly" } : {},
  head: ({ params }) => {
    const locale = routeLocale(params);
    const t = getTranslator(locale);
    return pageMeta({
      title: t("download.metaTitle"),
      description: t("download.metaDescription"),
      path: "/download",
      locale,
    });
  },
  component: Download,
});

const ALL_RELEASES_COMPONENTS = {
  github: (
    <a
      href="https://github.com/getpaseo/paseo/releases"
      target="_blank"
      rel="noopener noreferrer"
      className="underline hover:text-foreground transition-colors"
    />
  ),
};

function StableVersionLine({ version }: { version: string }) {
  const { t } = useTranslation();
  const locale = useLocale();
  return (
    <p className="text-muted-foreground">
      v{version}
      <span className="mx-2 text-muted-foreground/40">·</span>
      <Link
        {...changelogLink(version, locale)}
        className="underline underline-offset-4 decoration-border hover:text-foreground hover:decoration-current transition-colors"
      >
        {t("download.whatsNew")}
      </Link>
    </p>
  );
}

function Download() {
  const { t } = useTranslation();
  const locale = useLocale();
  const stable = useRelease();
  const nightly = useNightlyRelease();
  const { channel } = Route.useSearch();

  // Before the first Nightly publishes, a ?channel=nightly link shows Stable.
  const activeNightly = channel === "nightly" ? nightly : null;
  if (activeNightly) {
    return (
      <SiteShell width="default">
        <NightlyDownloadContent nightly={activeNightly} />
      </SiteShell>
    );
  }

  const urls = downloadUrls(stable);
  const thanks = (fileUrl: string) => thanksPageHref(fileUrl, locale);

  return (
    <SiteShell width="default">
      <div className="mb-10 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div>
          <h1 className="text-3xl md:text-4xl font-semibold tracking-tight mb-2">
            {t("download.title")}
          </h1>
          {stable && <StableVersionLine version={stable.version} />}
        </div>
        {nightly && <ChannelSwitch onNightly={false} />}
      </div>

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
          <PlatformRow icon={AppleIcon} label="macOS">
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <PillGroup>
                <DownloadPill href={thanks(urls.macAppleSilicon)} label="Apple Silicon" />
                <DownloadPill href={thanks(urls.macIntel)} label="Intel" />
              </PillGroup>
              <span className="text-xs text-muted-foreground">{t("download.macRequirement")}</span>
            </div>
          </PlatformRow>

          <PlatformRow icon={TerminalIcon} label="Homebrew">
            <CodeBlock size="sm">brew install --cask paseo</CodeBlock>
          </PlatformRow>

          <PlatformRow icon={WindowsIcon} label="Windows">
            <PillGroup>
              <DownloadPill
                href={thanks(urls.windowsExeX64)}
                label={urls.windowsExeArm64 ? "Intel / x64" : t("download.download")}
              />
              {urls.windowsExeArm64 && (
                <DownloadPill href={thanks(urls.windowsExeArm64)} label="ARM64" />
              )}
            </PillGroup>
          </PlatformRow>

          <PlatformRow icon={LinuxIcon} label="Linux">
            <PillGroup>
              <DownloadPill href={thanks(urls.linuxAppImage)} label="AppImage" />
              <DownloadPill href={thanks(urls.linuxDeb)} label="DEB" />
              <DownloadPill href={thanks(urls.linuxRpm)} label="RPM" />
            </PillGroup>
          </PlatformRow>
        </div>
      </section>

      {nightly && <NativeDesktopSection nightly={nightly} />}

      {/* Mobile */}
      <section className="rounded-xl border border-border bg-card/40 p-6 md:p-8 mb-6">
        <div className="flex items-center justify-between mb-8">
          <h2 className="text-2xl font-semibold">{t("download.mobile")}</h2>
          <PhoneIcon className="h-5 w-5 text-muted-foreground" />
        </div>

        <div className="divide-y divide-border">
          <PlatformRow icon={AndroidIcon} label="Android">
            <PillGroup>
              <DownloadPill href={playStoreUrl} label="Play Store" external />
              <DownloadPill href={thanks(urls.androidApk)} label="APK" />
            </PillGroup>
          </PlatformRow>

          <PlatformRow icon={AppleIcon} label="iOS">
            <PillGroup>
              <DownloadPill href={appStoreUrl} label="App Store" external />
            </PillGroup>
          </PlatformRow>
        </div>
      </section>

      {/* Web */}
      <section className="rounded-xl border border-border bg-card/40 p-6 md:p-8 mb-6">
        <div className="flex items-start justify-between mb-8">
          <div>
            <h2 className="text-2xl font-semibold">{t("download.web")}</h2>
            <p className="text-sm text-muted-foreground mt-1">{t("download.webDescription")}</p>
          </div>
          <GlobeIcon className="h-5 w-5 text-muted-foreground mt-1.5" />
        </div>

        <div className="divide-y divide-border">
          <PlatformRow icon={GlobeIcon} label={t("download.webApp")}>
            <PillGroup>
              <DownloadPill href={webAppUrl} label={t("download.open")} external />
            </PillGroup>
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
          <PlatformRow icon={TerminalIcon} label="npm">
            <CodeBlock size="sm">npm install -g @getpaseo/cli && paseo</CodeBlock>
          </PlatformRow>

          <PlatformRow icon={TerminalIcon} label="Nix">
            <CodeBlock size="sm">nix run github:getpaseo/paseo</CodeBlock>
          </PlatformRow>
        </div>
      </section>

      <p className="text-center text-xs text-muted-foreground mt-8">
        <Trans i18nKey="download.allReleases" components={ALL_RELEASES_COMPONENTS} />
      </p>
    </SiteShell>
  );
}
