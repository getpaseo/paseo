import * as React from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { useTranslation } from "react-i18next";
import { getLegacyDocsFragmentRedirect } from "~/docs";
import { openEnclosingExamples } from "~/docs-example-target";
import { type Locale, localizePath, splitLocalePath, useLocale } from "~/i18n";
import { getDocsHighlighter, docsRehypePlugins, docsRemarkPlugins } from "~/docs-rehype";

function getCodeText(children: React.ReactNode): string {
  return React.Children.toArray(children).join("");
}

function getLanguage(className: string | undefined): string | undefined {
  return className?.match(/language-([^\s]+)/)?.[1];
}

function DocsPre({
  children,
  node: _node,
  ...props
}: React.ComponentProps<"pre"> & { node?: unknown }) {
  const codeElement = React.Children.only(children);
  const codeProps = React.isValidElement<React.ComponentProps<"code">>(codeElement)
    ? codeElement.props
    : undefined;
  const code = getCodeText(codeProps?.children);
  const language = getLanguage(codeProps?.className);
  const [highlightedHtml, setHighlightedHtml] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;

    setHighlightedHtml(null);
    if (!language) return;
    const lang = language;

    async function highlight() {
      try {
        const highlighter = await getDocsHighlighter();
        if (cancelled) return;
        setHighlightedHtml(
          highlighter.codeToHtml(code.replace(/\n$/, ""), {
            lang,
            themes: {
              light: "github-light",
              dark: "catppuccin-mocha",
            },
            defaultColor: false,
          }),
        );
      } catch {
        if (!cancelled) setHighlightedHtml(null);
      }
    }

    void highlight();

    return () => {
      cancelled = true;
    };
  }, [code, language]);

  const highlightedMarkup = React.useMemo(
    () => (highlightedHtml ? { __html: highlightedHtml } : undefined),
    [highlightedHtml],
  );

  if (highlightedMarkup) {
    return <div dangerouslySetInnerHTML={highlightedMarkup} />;
  }

  return <pre {...props}>{children}</pre>;
}

function RefAnchorLink({
  href,
  className,
  children,
  "aria-label": ariaLabel,
  ...props
}: React.ComponentProps<"a">) {
  const { t } = useTranslation();
  const [copyFeedback, setCopyFeedback] = React.useState<{
    status: "idle" | "copied" | "failed";
    seq: number;
  }>({ status: "idle", seq: 0 });
  const copyAttemptRef = React.useRef(0);

  React.useEffect(() => {
    if (copyFeedback.status === "idle") return;
    const timer = window.setTimeout(
      () => setCopyFeedback((current) => ({ status: "idle", seq: current.seq })),
      2000,
    );
    return () => window.clearTimeout(timer);
  }, [copyFeedback.status, copyFeedback.seq]);

  const handleClick = React.useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      // Let browser shortcuts (Cmd/Ctrl/Shift/Alt/middle click) open the anchor normally.
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }

      // Keep the anchor click from collapsing an already-open <details> entry.
      event.preventDefault();
      event.stopPropagation();
      openEnclosingExamples(event.currentTarget);
      if (href) {
        if (window.location.hash !== href) {
          window.history.replaceState(window.history.state, "", href);
        }
        const url = `${window.location.origin}${window.location.pathname}${href}`;
        const attempt = ++copyAttemptRef.current;
        if (!navigator.clipboard?.writeText) {
          setCopyFeedback({ status: "failed", seq: attempt });
          return;
        }
        void (async () => {
          try {
            await navigator.clipboard.writeText(url);
            if (copyAttemptRef.current === attempt) {
              setCopyFeedback({ status: "copied", seq: attempt });
            }
          } catch {
            if (copyAttemptRef.current === attempt) {
              setCopyFeedback({ status: "failed", seq: attempt });
            }
          }
        })();
      }
    },
    [href],
  );

  const copyStatus = copyFeedback.status;

  let label = ariaLabel;
  let content: React.ReactNode = children;
  if (copyStatus === "copied") {
    label = t("docs.linkCopied");
    content = (
      <span className="docs-ref-anchor-icon" aria-hidden="true">
        ✓
      </span>
    );
  } else if (copyStatus === "failed") {
    label = t("docs.copyLinkFailed");
    content = (
      <span className="docs-ref-anchor-icon" aria-hidden="true">
        !
      </span>
    );
  }

  return (
    <a
      {...props}
      href={href}
      className={className}
      aria-label={label}
      title={copyStatus === "failed" ? t("docs.copyLinkFailed") : undefined}
      data-copied={copyStatus === "copied" ? "true" : undefined}
      data-copy-status={copyStatus === "idle" ? undefined : copyStatus}
      onClick={handleClick}
    >
      {content}
    </a>
  );
}

/** Links to other site pages stay in the reader's language; files and external URLs are unchanged. */
function markdownComponents(locale: Locale): Components {
  return {
    pre: DocsPre,
    a: ({ href, className, node: _node, ...props }) => {
      if (className?.split(/\s+/).includes("docs-ref-anchor")) {
        return <RefAnchorLink {...props} href={href} className={className} />;
      }
      return (
        <a
          {...props}
          className={className}
          href={href === undefined ? undefined : localizePath(href, locale)}
        />
      );
    },
  };
}

// A collapsed example hides everything inside it, so a link to one scrolls to
// nothing until the block is open. Legacy moved fragments redirect first because
// server redirects never see the URL hash.
function revealHashTarget(locale: Locale): void {
  const rawHash = window.location.hash;
  if (!rawHash) return;

  const currentPath = splitLocalePath(window.location.pathname).path.replace(/\/$/, "");
  const redirected = getLegacyDocsFragmentRedirect(currentPath, rawHash);
  if (redirected) {
    const [targetPath, targetHash] = redirected.split("#");
    const nextHash = targetHash ? `#${targetHash}` : "";
    if (targetPath && targetPath !== currentPath) {
      window.location.replace(
        `${localizePath(targetPath, locale)}${window.location.search}${nextHash}`,
      );
      return;
    }
    if (nextHash && window.location.hash !== nextHash) {
      window.history.replaceState(window.history.state, "", nextHash);
    }
  }

  const id = window.location.hash.slice(1);
  if (!id) return;
  const target = document.getElementById(decodeURIComponent(id));
  if (!target) return;
  openEnclosingExamples(target);
  target.scrollIntoView();
}

function useHashTarget(content: string, locale: Locale): void {
  React.useEffect(() => {
    const run = () => revealHashTarget(locale);
    const frame = window.requestAnimationFrame(run);
    window.addEventListener("hashchange", run);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", run);
    };
  }, [content, locale]);
}

/** Renders Markdown written in `lang`, which differs from the page's language for a fallback. */
export function DocsMarkdown({ children, lang }: { children: string; lang: Locale }) {
  const { t } = useTranslation();
  const locale = useLocale();
  useHashTarget(children, locale);
  const anchorLabel = t("docs.headingAnchor");
  const rehypePlugins = React.useMemo(() => docsRehypePlugins(anchorLabel), [anchorLabel]);
  const components = React.useMemo(() => markdownComponents(locale), [locale]);

  return (
    <div className="docs-prose" lang={lang}>
      <ReactMarkdown
        remarkPlugins={docsRemarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
