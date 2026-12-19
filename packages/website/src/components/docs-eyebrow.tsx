import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { useSectionLabel } from "~/components/docs-nav";
import { type Doc, docsProductId, getDocAncestors } from "~/docs";
import { useLocale } from "~/i18n";

/**
 * Where a page sits, above its title. Core's sections stand on their own; another product's are
 * prefixed with its name.
 */
export function DocsEyebrow({ doc }: { doc: Doc }) {
  const { t } = useTranslation();
  const sectionLabel = useSectionLabel();
  const product = docsProductId(doc.slug);
  const parts = [
    ...(product === "core" ? [] : [t(`docs.products.${product}.name`)]),
    ...getDocAncestors(doc, useLocale()).map(sectionLabel),
  ];

  if (parts.length === 0) return null;

  return (
    <p className="mb-1.5 flex flex-wrap items-center gap-x-1.5 text-[13px] leading-5 text-muted-foreground">
      {parts.map((part, index) => (
        <Fragment key={part}>
          {index > 0 && (
            <span aria-hidden="true" className="text-extra-muted-foreground">
              /
            </span>
          )}
          <span>{part}</span>
        </Fragment>
      ))}
    </p>
  );
}
