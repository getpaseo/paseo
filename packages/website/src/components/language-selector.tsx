import { useLocation } from "@tanstack/react-router";
import { Languages } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  ghostControlClass,
  MenuChevron,
  MenuRowContent,
  menuRowClass,
} from "~/components/controls";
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

/**
 * `ghost` sits among a header's controls, `pill` is a boxed control of its own, and `row` is a
 * full-width row in a drawer list.
 */
const APPEARANCE = {
  ghost: {
    root: "relative inline-flex",
    button: ghostControlClass({ shape: "label" }),
  },
  pill: {
    root: "relative inline-flex",
    button: `inline-flex h-7 min-w-10 items-center justify-center rounded-lg border border-border bg-card px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground max-lg:h-8 ${FOCUS_CLASS}`,
  },
  row: {
    root: "relative",
    button: menuRowClass(),
  },
};

/**
 * Switches the page to the same page in another language, keeping its query and hash so filters
 * and anchors survive. The URL carries the choice, so every link on the new page stays in it.
 *
 * The header controls show the language abbreviated; the drawer row names it in full; the menu
 * names every language in itself.
 */
export function LanguageSelector({
  appearance = "ghost",
}: {
  appearance?: keyof typeof APPEARANCE;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const location = useLocation();
  const { path } = splitLocalePath(location.pathname);
  const suffix = `${location.searchStr}${location.hash ? `#${location.hash}` : ""}`;
  const button = useMemo(
    () => <LanguageButton appearance={appearance} locale={locale} />,
    [appearance, locale],
  );

  return (
    <Menu
      className={APPEARANCE[appearance].root}
      buttonLabel={t("languageSelector.current", { language: LANGUAGE_NAMES[locale] })}
      buttonClassName={APPEARANCE[appearance].button}
      button={button}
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

function LanguageButton({
  appearance,
  locale,
}: {
  appearance: keyof typeof APPEARANCE;
  locale: Locale;
}) {
  const { t } = useTranslation();
  const abbreviation = (
    <span className="font-medium tracking-wide">{LANGUAGE_ABBREVIATIONS[locale]}</span>
  );
  if (appearance === "pill") return abbreviation;
  if (appearance === "row") {
    return (
      <MenuRowContent
        label={t("languageSelector.label")}
        value={LANGUAGE_NAMES[locale]}
        trailing="menu"
      >
        <Languages size={16} strokeWidth={1.75} />
      </MenuRowContent>
    );
  }
  return (
    <>
      <Languages size={15} strokeWidth={1.75} aria-hidden="true" />
      {abbreviation}
      <MenuChevron />
    </>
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
