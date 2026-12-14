import { Check, ChevronDown, Copy, FileText } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Menu, MenuAction, MenuLink } from "~/components/menu";

const BUTTON_CLASS =
  "inline-flex h-full items-center justify-center transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text";

const CHEVRON = <ChevronDown aria-hidden="true" className="size-3.5" />;

/** Copies the page's Markdown, with the other ways to get at it behind the chevron. */
export function DocsCopyPage({ content, markdownHref }: { content: string; markdownHref: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);

  const copy = useCallback(() => {
    navigator.clipboard.writeText(content).then(() => setCopied(true));
  }, [content]);

  const Icon = copied ? Check : Copy;

  return (
    <div className="inline-flex h-7 rounded-[7px] border border-border bg-background text-xs font-medium text-muted-foreground max-sm:h-8">
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? t("docs.copied") : t("docs.copyPage")}
        className={`${BUTTON_CLASS} gap-1.5 rounded-l-[6px] px-2.5 max-sm:w-9`}
      >
        <Icon aria-hidden="true" className="size-3.5" />
        {/* Both labels hold their space, so confirming a copy does not resize the button. */}
        <span className="grid whitespace-nowrap *:[grid-area:1/1] max-sm:hidden">
          <span className={copied ? "invisible" : undefined}>{t("docs.copyPage")}</span>
          <span className={copied ? undefined : "invisible"}>{t("docs.copied")}</span>
        </span>
      </button>
      <Menu
        className="relative flex border-l border-border"
        buttonLabel={t("docs.copyOptions")}
        buttonClassName={`${BUTTON_CLASS} w-7 rounded-r-[6px] aria-expanded:bg-muted aria-expanded:text-foreground max-sm:w-9`}
        button={CHEVRON}
        menuLabel={t("docs.copyOptions")}
        menuClassName="right-0 min-w-48"
      >
        <MenuAction onSelect={copy}>
          <Copy aria-hidden="true" className="size-3.5 shrink-0" />
          {t("docs.copyMarkdown")}
        </MenuAction>
        <MenuLink href={markdownHref} newTab>
          <FileText aria-hidden="true" className="size-3.5 shrink-0" />
          {t("docs.viewMarkdown")}
        </MenuLink>
      </Menu>
    </div>
  );
}
