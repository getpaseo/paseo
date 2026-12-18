import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type DocHeading } from "~/docs";
import { openEnclosingExamples } from "~/docs-example-target";

interface DocsOutlineProps {
  headings: DocHeading[];
}

function clsx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

function OutlineLink({
  heading,
  active,
  onActivate,
}: {
  heading: DocHeading;
  active: boolean;
  onActivate: (id: string) => void;
}) {
  const handleClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      const element = document.getElementById(heading.id);
      if (element) {
        openEnclosingExamples(element);
        element.scrollIntoView({ behavior: "smooth" });
        window.history.replaceState(null, "", `#${heading.id}`);
        onActivate(heading.id);
      }
    },
    [heading.id, onActivate],
  );

  return (
    <a
      href={`#${heading.id}`}
      onClick={handleClick}
      className={clsx(
        "block py-1 transition-colors border-l-2 -ml-px",
        heading.depth === 2 && "pl-3",
        heading.depth === 3 && "pl-6",
        heading.depth >= 4 && "pl-9",
        active
          ? "text-foreground border-primary"
          : "text-muted-foreground hover:text-foreground border-transparent",
      )}
    >
      {heading.text}
    </a>
  );
}

/**
 * In a tall enough window the outline gives up height to what sits under it and
 * scrolls inside itself; in a short one the whole column scrolls. The fade is
 * taller than one heading, so a cut-off list always shows it, and no taller than
 * the bottom padding, so a list that fits never does.
 */
const OUTLINE_CLASS = clsx(
  "shrink-0 pt-[42px] pr-4 pb-10 scroll-pb-10",
  "[mask-image:linear-gradient(to_bottom,black_calc(100%-2.5rem),transparent_calc(100%-0.5rem))]",
  "[@media(min-height:36rem)]:min-h-0 [@media(min-height:36rem)]:shrink",
  "[@media(min-height:36rem)]:overflow-y-auto",
);

export function DocsOutline({ headings }: DocsOutlineProps) {
  const { t } = useTranslation();
  const [activeId, setActiveId] = useState<string | null>(() =>
    headings.length > 0 ? headings[0].id : null,
  );

  useEffect(() => {
    setActiveId(headings.length > 0 ? headings[0].id : null);
  }, [headings]);

  useEffect(() => {
    if (headings.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => entry.target.id);
        if (visible.length > 0) {
          setActiveId(visible[0]);
        }
      },
      {
        rootMargin: "-10% 0px -70% 0px",
        threshold: 0,
      },
    );

    for (const heading of headings) {
      const element = document.getElementById(heading.id);
      if (element) observer.observe(element);
    }

    return () => observer.disconnect();
  }, [headings]);

  if (headings.length === 0) return null;

  return (
    <nav aria-label={t("docs.onThisPage")} className={OUTLINE_CLASS}>
      <div className="text-xs font-medium text-muted-foreground mb-3 px-3">
        {t("docs.onThisPage")}
      </div>
      <ul className="space-y-1 border-l border-border">
        {headings.map((heading) => (
          <li key={heading.id} className="text-sm">
            <OutlineLink
              heading={heading}
              active={activeId === heading.id}
              onActivate={setActiveId}
            />
          </li>
        ))}
      </ul>
    </nav>
  );
}
