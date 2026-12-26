import { Monitor } from "lucide-react";
import * as React from "react";
import { Trans, useTranslation } from "react-i18next";
import { CommandDialog } from "~/components/command-dialog";
import {
  AppleIcon,
  appStoreUrl,
  getDesktopDownload,
  MOBILE_STORES,
  PlayStoreIcon,
  playStoreUrl,
  TerminalIcon,
} from "~/downloads";
import { useLocale, useLocalizePath } from "~/i18n";
import { type DesktopPlatform, isMobilePlatform, type MobilePlatform } from "~/platform";
import { useRelease, useVisitorPlatform } from "~/routes/__root";

export const PRIMARY_CTA_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-foreground px-4 py-2.5 text-sm font-medium text-background hover:bg-foreground/90 transition-colors";
const SECONDARY_CTA_CLASS =
  "inline-flex items-center justify-center gap-2 rounded-lg border border-hairline-strong px-3 py-2.5 text-sm text-foreground hover:bg-surface-hover transition-colors";

/** The visitor's own download first, then the stores and the server. */
export function DownloadActions({ align = "left" }: { align?: "left" | "center" }) {
  const platform = useVisitorPlatform();
  const onPhone = isMobilePlatform(platform);
  // The main button keeps a row of its own on phones, so the small ones never wrap apart.
  return (
    <div
      className={`flex flex-col gap-3 sm:flex-row sm:items-center ${
        align === "center" ? "items-center sm:justify-center" : "items-start"
      }`}
    >
      {onPhone ? (
        <StoreButton platform={platform} />
      ) : (
        <DesktopDownloadButton platform={platform} />
      )}
      <div className="flex items-center gap-3">
        {onPhone ? <DesktopAppLink /> : <StoreIconLinks />}
        <ServerInstallButton />
      </div>
    </div>
  );
}

function DesktopDownloadButton({ platform }: { platform: DesktopPlatform }) {
  const { t } = useTranslation();
  const download = getDesktopDownload(useRelease(), platform, useLocale());
  const Icon = download.icon;
  return (
    <a href={download.href} className={PRIMARY_CTA_CLASS}>
      <Icon className="h-4 w-4" />
      {t("landing.getStarted.downloadFor", { platform: download.label })}
    </a>
  );
}

function StoreButton({ platform }: { platform: MobilePlatform }) {
  const { t } = useTranslation();
  const store = MOBILE_STORES[platform];
  const Icon = store.icon;
  return (
    <a href={store.href} target="_blank" rel="noopener noreferrer" className={PRIMARY_CTA_CLASS}>
      <Icon className="h-4 w-4" />
      {t("landing.getStarted.getStoreApp", { store: store.label })}
    </a>
  );
}

// On a phone the desktop build is the secondary path, so it points at /download
// instead of handing the visitor a .dmg they cannot open.
function DesktopAppLink() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <a href={localize("/download")} className={SECONDARY_CTA_CLASS}>
      <Monitor className="h-4 w-4" strokeWidth={1.5} />
      {t("landing.getStarted.desktopApp")}
    </a>
  );
}

function StoreIconLinks() {
  return (
    <>
      <a
        href={appStoreUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={SECONDARY_CTA_CLASS}
        aria-label="App Store"
      >
        <AppleIcon className="h-5 w-5" />
      </a>
      <a
        href={playStoreUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={SECONDARY_CTA_CLASS}
        aria-label="Google Play"
      >
        <PlayStoreIcon className="h-5 w-5 grayscale" />
      </a>
    </>
  );
}

const SERVER_INSTALL_FOOTNOTE_COMPONENTS = {
  code: <span className="font-mono text-muted-foreground" />,
};

function ServerInstallButton() {
  const { t } = useTranslation();
  const trigger = React.useMemo(
    () => (
      <span
        className="inline-flex items-center justify-center rounded-lg border border-hairline-strong px-3 py-2.5 text-foreground hover:bg-surface-hover transition-colors"
        aria-label={t("landing.getStarted.serverInstallLabel")}
      >
        <TerminalIcon className="h-5 w-5" />
      </span>
    ),
    [t],
  );
  const footnote = React.useMemo(
    () => (
      <Trans
        i18nKey="landing.getStarted.serverInstallFootnote"
        components={SERVER_INSTALL_FOOTNOTE_COMPONENTS}
      />
    ),
    [],
  );
  return (
    <CommandDialog
      trigger={trigger}
      title={t("landing.getStarted.serverInstallTitle")}
      description={t("landing.getStarted.serverInstallDescription")}
      command="npm install -g @getpaseo/cli && paseo"
      footnote={footnote}
    />
  );
}
