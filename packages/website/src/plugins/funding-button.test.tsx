import type { TFunction } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ResolvedPluginFundingLink } from "@getpaseo/protocol/plugin-registry";
import en from "~/i18n/resources/en.json";
import { FundingButton } from "./funding-button";

const t = ((key: string) => {
  const parts = key.split(".");
  let current: unknown = en;
  for (const part of parts) {
    if (current && typeof current === "object" && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof current === "string" ? current : key;
}) as unknown as TFunction;

const PLATFORM_CASES: ReadonlyArray<{
  entry: ResolvedPluginFundingLink;
  expectedLabel: string;
}> = [
  {
    entry: { platform: "github", url: "https://github.com/sponsors/acme" },
    expectedLabel: "Sponsor on GitHub",
  },
  {
    entry: { platform: "kofi", url: "https://ko-fi.com/acme" },
    expectedLabel: "Support on Ko-fi",
  },
  {
    entry: { platform: "buymeacoffee", url: "https://buymeacoffee.com/acme" },
    expectedLabel: "Buy Me a Coffee",
  },
  {
    entry: { platform: "opencollective", url: "https://opencollective.com/acme" },
    expectedLabel: "Sponsor on Open Collective",
  },
  {
    entry: { platform: "patreon", url: "https://patreon.com/acme" },
    expectedLabel: "Support on Patreon",
  },
  {
    entry: { platform: "polar", url: "https://polar.sh/acme" },
    expectedLabel: "Sponsor on Polar",
  },
  {
    entry: { platform: "liberapay", url: "https://liberapay.com/acme" },
    expectedLabel: "Donate on Liberapay",
  },
  {
    entry: { platform: "paypal", url: "https://paypal.me/acme" },
    expectedLabel: "Donate via PayPal",
  },
];

const CUSTOM_LABEL_ENTRY: ResolvedPluginFundingLink = {
  platform: "kofi",
  url: "https://ko-fi.com/acme",
  label: "Tip on Ko-fi",
};

const GENERIC_ENTRY: ResolvedPluginFundingLink = {
  url: "https://ifdian.net/a/xrsec",
};

describe("FundingButton (website)", () => {
  it.each(PLATFORM_CASES)(
    "renders branded mark and label for $entry.platform",
    ({ entry, expectedLabel }) => {
      const html = renderToStaticMarkup(<FundingButton entry={entry} t={t} />);
      expect(html).toContain(`data-funding-platform="${entry.platform}"`);
      expect(html).toContain(`href="${entry.url}"`);
      expect(html).toContain(expectedLabel);
      expect(html).toContain("<svg");
    },
  );

  it("uses custom label when supplied and falls back to generic sponsor styling for custom URLs", () => {
    const customLabelHtml = renderToStaticMarkup(
      <FundingButton entry={CUSTOM_LABEL_ENTRY} t={t} />,
    );
    expect(customLabelHtml).toContain("Tip on Ko-fi");
    expect(customLabelHtml).toContain('data-funding-platform="kofi"');

    const genericHtml = renderToStaticMarkup(<FundingButton entry={GENERIC_ENTRY} t={t} />);
    expect(genericHtml).toContain('data-funding-platform="custom"');
    expect(genericHtml).toContain("Sponsor");
    expect(genericHtml).toContain('href="https://ifdian.net/a/xrsec"');
  });
});
