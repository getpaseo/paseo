import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { KNOWN_PLUGIN_FUNDING_PLATFORMS } from "@getpaseo/protocol/plugin-registry";
import { pluginGallery } from "@/i18n/resources/plugin-gallery";
import { darkTheme, lightTheme } from "@/styles/theme";
import { contrastRatio } from "@/utils/color";
import {
  FUNDING_BRAND_PALETTES,
  FUNDING_ICON_SPECS,
  galleryFundingButtonLabel,
} from "./funding-brand";

const enT = ((key: string) => {
  const prefix = "settings.plugins.gallery.";
  const path = key.startsWith(prefix) ? key.slice(prefix.length).split(".") : key.split(".");
  let current: unknown = pluginGallery.en;
  for (const part of path) {
    if (current && typeof current === "object" && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof current === "string" ? current : key;
}) as unknown as TFunction;

describe("gallery funding branding", () => {
  it("provides icon specs, localized labels, and light/dark palettes for every recognized platform", () => {
    for (const platform of KNOWN_PLUGIN_FUNDING_PLATFORMS) {
      expect(FUNDING_ICON_SPECS[platform].primary.length).toBeGreaterThan(20);
      const label = galleryFundingButtonLabel({ platform, url: "https://example.com" }, enT);
      expect(label).not.toContain("sponsorPlatforms");
      expect(label.length).toBeGreaterThan(0);
    }

    expect(
      galleryFundingButtonLabel(
        { platform: "kofi", url: "https://ko-fi.com/acme", label: "Buy me tea" },
        enT,
      ),
    ).toBe("Buy me tea");
    expect(galleryFundingButtonLabel({ url: "https://ifdian.net/a/xrsec" }, enT)).toBe("Sponsor");
  });

  it("names each platform the way that platform asks to be supported", () => {
    const labels = [...KNOWN_PLUGIN_FUNDING_PLATFORMS].map((platform) => [
      platform,
      galleryFundingButtonLabel({ platform, url: "https://example.com" }, enT),
    ]);

    expect(Object.fromEntries(labels)).toEqual({
      github: "Sponsor on GitHub",
      kofi: "Support on Ko-fi",
      buymeacoffee: "Buy Me a Coffee",
      opencollective: "Sponsor on Open Collective",
      patreon: "Support on Patreon",
      polar: "Sponsor on Polar",
      liberapay: "Donate on Liberapay",
      paypal: "Donate via PayPal",
    });
  });

  it("clears WCAG non-text contrast for brand icons on built-in light and dark Paseo card surfaces", () => {
    const builtInThemes = [
      { name: "light", theme: lightTheme },
      { name: "dark", theme: darkTheme },
    ] as const;

    for (const option of builtInThemes) {
      const surface = option.theme.colors.surface1;
      for (const platform of KNOWN_PLUGIN_FUNDING_PLATFORMS) {
        const palette = FUNDING_BRAND_PALETTES[platform][option.theme.colorScheme];
        expect(
          contrastRatio(palette.icon, surface),
          `${platform} icon contrast in ${option.name} mode`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });
});
