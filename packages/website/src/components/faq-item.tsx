import { Plus } from "lucide-react";
import type { ReactNode } from "react";

/** A question that opens to its answer. `className` sets its vertical padding within the list. */
export function FAQItem({
  question,
  className = "py-5 first:pt-4 last:pb-4",
  children,
}: {
  question: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={`group ${className}`}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-6 rounded-sm text-[15px] font-medium text-foreground/90 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
        <span>{question}</span>
        <Plus
          aria-hidden="true"
          strokeWidth={1.75}
          className="size-3.5 shrink-0 text-extra-muted-foreground transition-[rotate,color] group-open:rotate-45 group-hover:text-foreground"
        />
      </summary>
      <div className="prose mt-3 max-w-2xl space-y-2.5 text-sm leading-relaxed text-muted-foreground">
        {children}
      </div>
    </details>
  );
}
