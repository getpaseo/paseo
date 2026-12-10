import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useLocalizePath } from "~/i18n";
import { pluginOwnerHref } from "./links";
import { type Author, authorAvatarUrl } from "./registry";

const SIZE_CLASS = {
  xs: "h-4 w-4 text-[8px]",
  sm: "h-5 w-5 text-[10px]",
  lg: "h-14 w-14 text-xl",
} as const;

export function AuthorAvatar({ author, size }: { author: Author; size: keyof typeof SIZE_CLASS }) {
  const url = authorAvatarUrl(author);
  const className = `flex flex-shrink-0 items-center justify-center overflow-hidden rounded-full border border-hairline bg-surface-hover font-medium text-muted-foreground ${SIZE_CLASS[size]}`;
  if (url) {
    return (
      <span className={className}>
        <img src={url} alt="" loading="lazy" className="h-full w-full object-cover" />
      </span>
    );
  }
  return (
    <span aria-hidden className={className}>
      {author.name.charAt(0).toUpperCase()}
    </span>
  );
}

const DEFAULT_CLASS =
  "inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors";

/** Link to the author's plugin list. Renders avatar and name unless children are given. */
export function AuthorLink({
  author,
  className = DEFAULT_CLASS,
  children,
}: {
  author: Author;
  className?: string;
  children?: ReactNode;
}) {
  const localize = useLocalizePath();
  return (
    <Link to={localize(pluginOwnerHref(author.username))} className={className}>
      {children ?? (
        <>
          <AuthorAvatar author={author} size="sm" />
          {author.name}
        </>
      )}
    </Link>
  );
}
