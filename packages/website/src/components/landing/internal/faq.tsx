import * as React from "react";
import { Trans, useTranslation } from "react-i18next";
import { FAQItem } from "~/components/faq-item";
import { Section, SectionHead, Split } from "~/components/section";
import { useLocalizePath } from "~/i18n";

const FAQ_ENTRIES = [
  "free",
  "code",
  "agents",
  "providers",
  "desktop",
  "voice",
  "network",
  "git",
  "ban",
  "worktrees",
] as const;

const FAQ_LINKS = {
  relay: "/docs/security/relay-encryption",
  agents: "/agents",
  muse: "/docs/providers/muse-code",
  voice: "/docs/voice",
  connectivity: "/docs/server/remote-access",
  worktrees: "/docs/worktrees",
};

export function FAQSection() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const heading = React.useMemo(
    () => <SectionHead id="home-faq-heading" title={t("landing.faq.title")} />,
    [t],
  );
  const links = React.useMemo(
    () =>
      Object.fromEntries(
        Object.entries(FAQ_LINKS).map(([name, href]) => [
          name,
          <a key={name} href={localize(href)} className="underline hover:text-foreground" />,
        ]),
      ),
    [localize],
  );
  return (
    <Section labelledBy="home-faq-heading">
      <Split align="start" text={heading}>
        {FAQ_ENTRIES.map((entry) => (
          <FAQItem
            key={entry}
            question={t(`landing.faq.${entry}Question`)}
            className="py-3 first:pt-1.5"
          >
            <Trans i18nKey={`landing.faq.${entry}Answer`} components={links} />
          </FAQItem>
        ))}
      </Split>
    </Section>
  );
}
