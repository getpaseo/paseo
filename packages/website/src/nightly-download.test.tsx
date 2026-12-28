import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NativeDesktopSection, NightlyDownloadContent } from "~/components/download-sections";
import { testFlightBetaUrl, thanksPageHref } from "~/downloads";
import { LocaleProvider } from "~/i18n";
import { type NightlyRecord, type NightlyRelease, parseNightlyRecord } from "~/nightly-release";

async function renderOnPage(element: ReactElement, path = "/download") {
  const rootRoute = createRootRoute();
  const localeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/{-$locale}",
    component: () => <LocaleProvider>{element}</LocaleProvider>,
  });
  const downloadRoute = createRoute({
    getParentRoute: () => localeRoute,
    path: "/download",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([localeRoute.addChildren([downloadRoute])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

const FULL_NIGHTLY: NightlyRelease = {
  newest: "0.21.5-nightly.20261215.1",
  macos: "0.21.5-nightly.20261215.1",
  windows: "0.21.5-nightly.20261215.1",
  linux: "0.21.5-nightly.20261215.1",
  npm: "0.21.5-nightly.20261215.1",
  android: "0.21.5-nightly.20261215.1",
  ios: "0.21.5-nightly.20261215.1",
  gpuiMacos: "0.21.5-nightly.20261215.1",
  gpuiLinux: "0.21.5-nightly.20261215.1",
};

const OLDER_NATIVE_LINUX_NIGHTLY: NightlyRelease = {
  ...FULL_NIGHTLY,
  gpuiLinux: "0.21.5-nightly.20261214.1",
};

const NATIVE_MAC_ONLY_NIGHTLY: NightlyRelease = { ...FULL_NIGHTLY, gpuiLinux: null };

const NO_NATIVE_NIGHTLY: NightlyRelease = { ...FULL_NIGHTLY, gpuiMacos: null, gpuiLinux: null };

const IOS_ONLY_NIGHTLY: NightlyRelease = {
  ...FULL_NIGHTLY,
  android: null,
};

function fullNightlyWith(record: NightlyRecord): NightlyRelease {
  return { ...FULL_NIGHTLY, ...record };
}

describe("NightlyDownloadContent mobile card", () => {
  it("renders Android APK and iOS TestFlight when both mobile Nightlies have published", async () => {
    const html = await renderOnPage(<NightlyDownloadContent nightly={FULL_NIGHTLY} />);

    expect(html).toContain(">Mobile<");
    expect(html).toContain(">Android<");
    expect(html).toContain(">iOS<");

    const expectedApkHref = thanksPageHref(
      "https://github.com/getpaseo/paseo/releases/download/v0.21.5-nightly.20261215.1/Paseo-0.21.5-nightly.20261215.1-android.apk",
      "en",
    ).replaceAll("&", "&amp;");
    expect(html).toContain(`href="${expectedApkHref}"`);
    expect(html).toContain(
      'href="https://github.com/getpaseo/paseo/releases/tag/v0.21.5-nightly.20261215.1"',
    );
    expect(html).toContain(">APK<");
    expect(html).toContain("Paseo Nightly");

    expect(html).toContain(`href="${testFlightBetaUrl}"`);
    expect(html).toContain(">TestFlight<");
    expect(html).toContain("App Store");

    expect(html).not.toContain("No Nightly yet");
    expect(html).not.toContain("Mobile apps follow Stable");
  });

  it("treats pendingPlatforms.ios as unavailable while showing published Android APK", async () => {
    const record = parseNightlyRecord({
      schemaVersion: 1,
      nightlies: [
        {
          version: "0.21.5-nightly.20261215.1",
          commit: "a".repeat(40),
          platforms: {
            macos: { availableAt: "2026-12-15T05:40:00.000Z" },
            windows: { availableAt: "2026-12-15T05:40:00.000Z" },
            linux: { availableAt: "2026-12-15T05:40:00.000Z" },
            npm: { availableAt: "2026-12-15T05:40:00.000Z" },
            android: { availableAt: "2026-12-15T05:40:00.000Z" },
          },
          pendingPlatforms: {
            ios: {
              appVersion: "0.999.0",
              buildNumber: "2026121501",
              submittedAt: "2026-12-15T05:30:00.000Z",
            },
          },
        },
      ],
    });
    expect(record).not.toBeNull();

    const html = await renderOnPage(<NightlyDownloadContent nightly={fullNightlyWith(record!)} />);

    expect(html).toContain(">APK<");
    expect(html).not.toContain(`href="${testFlightBetaUrl}"`);
    expect(html).not.toContain(">TestFlight<");
    expect(html).toContain("No Nightly yet");
  });

  it("shows TestFlight when only iOS has published and fallback for missing Android", async () => {
    const html = await renderOnPage(<NightlyDownloadContent nightly={IOS_ONLY_NIGHTLY} />);

    expect(html).not.toContain(">APK<");
    expect(html).toContain(`href="${testFlightBetaUrl}"`);
    expect(html).toContain(">TestFlight<");
    expect(html).toContain("No Nightly yet");
  });

  it("renders Chinese mobile Nightly copy and localized thanks href on /zh-CN", async () => {
    const html = await renderOnPage(
      <NightlyDownloadContent nightly={FULL_NIGHTLY} />,
      "/zh-CN/download",
    );

    expect(html).toContain(">移动端<");
    expect(html).toContain("作为 Paseo Nightly 并行安装");
    expect(html).toContain("会覆盖 App Store 版 Paseo");
    expect(html).toContain("/zh-CN/download/thanks?");
  });
});

/** The text a reader sees, without the versions that also appear inside link addresses. */
function visibleText(html: string) {
  return html.replaceAll(/<[^>]*>/g, " ");
}

function thanksLinkTo(file: string) {
  const url = `https://github.com/getpaseo/paseo/releases/download/${file}`;
  return `href="${thanksPageHref(url, "en").replaceAll("&", "&amp;")}"`;
}

describe("NativeDesktopSection", () => {
  it("links each platform to its own native build", async () => {
    const html = await renderOnPage(<NativeDesktopSection nightly={OLDER_NATIVE_LINUX_NIGHTLY} />);

    expect(html).toContain("Native Desktop (Experimental)");
    const [, macRow, linuxRow] = html.split(/>(?:macOS|Linux)</);
    expect(visibleText(macRow)).toContain("v0.21.5-nightly.20261215.1");
    expect(macRow).toContain(
      thanksLinkTo(
        "v0.21.5-nightly.20261215.1/Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-0.21.5-nightly.20261215.1.dmg",
      ),
    );
    expect(visibleText(linuxRow)).toContain("v0.21.5-nightly.20261214.1");
    expect(linuxRow).toContain(
      thanksLinkTo(
        "v0.21.5-nightly.20261214.1/Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-0.21.5-nightly.20261214.1.tar.gz",
      ),
    );
  });

  it("leaves out a platform with no native build, and the section when there are none", async () => {
    const macOnly = await renderOnPage(<NativeDesktopSection nightly={NATIVE_MAC_ONLY_NIGHTLY} />);
    expect(macOnly).toContain(">macOS<");
    expect(macOnly).not.toContain(">Linux<");

    const none = await renderOnPage(<NativeDesktopSection nightly={NO_NATIVE_NIGHTLY} />);
    expect(none).toBe("");
  });

  it("is translated on /zh-CN", async () => {
    const html = await renderOnPage(
      <NativeDesktopSection nightly={FULL_NIGHTLY} />,
      "/zh-CN/download",
    );

    expect(html).toContain("原生桌面端（实验性）");
    expect(html).toContain("/zh-CN/download/thanks?");
  });
});
