import { ArrowRight, ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";

/** A text link with a faint arrow: right for this site, up and right for a link that leaves it. */
export function QuietLink({
  href,
  external = false,
  className = "",
  children,
}: {
  href: string;
  external?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const Arrow = external ? ArrowUpRight : ArrowRight;
  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={`group inline-flex items-center gap-1.5 rounded-sm text-sm leading-5 whitespace-nowrap text-foreground/85 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring ${className}`}
    >
      {children}
      <Arrow
        aria-hidden="true"
        strokeWidth={1.75}
        className="size-3.5 shrink-0 text-extra-muted-foreground transition-colors group-hover:text-foreground"
      />
    </a>
  );
}
