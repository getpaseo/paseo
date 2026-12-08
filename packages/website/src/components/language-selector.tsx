import { useLocation } from "@tanstack/react-router";
import { ChevronDown, Languages } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Menu, MenuLink } from "~/components/menu";
import {
  LANGUAGE_ABBREVIATIONS,
  LANGUAGE_NAMES,
  LOCALES,
  type Locale,
  localizePath,
  splitLocalePath,
  useLocale,
} from "~/i18n";

const FOCUS_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text";

/** `inline` sits among a header's links; `pill` is a boxed control of its own. */
const APPEARANCE = {
  inline: `group -mx-1.5 inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground aria-expanded:text-foreground ${FOCUS_CLASS}`,
  pill: `inline-flex h-7 min-w-10 items-center justify-center rounded-lg border border-border bg-card px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground max-lg:h-8 ${FOCUS_CLASS}`,
};

/**
 * Switches the page to the same page in another language, keeping its query and hash so filters
 * and anchors survive. The URL carries the choice, so every link on the new page stays in it.
 *
 * The button shows the language abbreviated; the menu names every language in itself.
 */
export function LanguageSelector({
  appearance = "inline",
}: {
  appearance?: keyof typeof APPEARANCE;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const location = useLocation();
  const { path } = splitLocalePath(location.pathname);
  const suffix = `${location.searchStr}${location.hash ? `#${location.hash}` : ""}`;
  const abbreviation = (
    <span className="font-medium tracking-wide">{LANGUAGE_ABBREVIATIONS[locale]}</span>
  );

  return (
    <Menu
      className="relative inline-flex"
      buttonLabel={t("languageSelector.current", { language: LANGUAGE_NAMES[locale] })}
      buttonClassName={APPEARANCE[appearance]}
      button={
        appearance === "pill" ? (
          abbreviation
        ) : (
          <>
            <Languages size={16} aria-hidden="true" />
            {abbreviation}
            <ChevronDown
              size={14}
              aria-hidden="true"
              className="transition-transform group-aria-expanded:rotate-180"
            />
          </>
        )
      }
      menuLabel={t("languageSelector.label")}
      menuClassName="right-0 min-w-44"
    >
      {LOCALES.map((option) => (
        <MenuLink
          key={option}
          href={`${localizePath(path, option)}${suffix}`}
          hrefLang={option}
          checked={option === locale}
        >
          <LanguageName language={option} />
        </MenuLink>
      ))}
    </Menu>
  );
}

function LanguageName({ language }: { language: Locale }) {
  const { t } = useTranslation();
  const localName = t(`languageSelector.names.${language}`);
  return (
    <span className="flex flex-col">
      <span lang={language}>{LANGUAGE_NAMES[language]}</span>
      {localName !== LANGUAGE_NAMES[language] && (
        <span className="text-xs text-extra-muted-foreground">{localName}</span>
      )}
    </span>
  );
}
