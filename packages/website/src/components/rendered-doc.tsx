import { useTranslation } from "react-i18next";
import { DocsCopyPage } from "~/components/docs-copy-page";
import { DocsEyebrow } from "~/components/docs-eyebrow";
import { DocsMarkdown } from "~/components/docs-markdown";
import { DocsSourceFooter } from "~/components/docs-source-footer";
import { UntranslatedNotice } from "~/components/untranslated-notice";
import { docMarkdownPath, getDoc } from "~/docs";
import { useLocale } from "~/i18n";

export function RenderedDoc({ slug }: { slug: string }) {
  const { t } = useTranslation();
  const doc = getDoc(slug, useLocale());

  if (!doc) {
    return <p className="text-muted-foreground">{t("docs.notFound")}</p>;
  }

  return (
    <>
      <DocsEyebrow doc={doc} />
      <UntranslatedNotice contentLocale={doc.locale} />
      {/* Floated so the title shares its row and a long one wraps around. The offset centers the
          button on the title's first line; `z-10` keeps it above the heading's own box. */}
      <div className="relative z-10 float-right mt-[5px] ml-4 max-sm:mt-0">
        <DocsCopyPage key={doc.href} content={doc.content} markdownHref={docMarkdownPath(doc)} />
      </div>
      <DocsMarkdown lang={doc.locale}>{doc.content}</DocsMarkdown>
      <DocsSourceFooter doc={doc} />
    </>
  );
}
