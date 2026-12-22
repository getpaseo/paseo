import type { ReactNode } from "react";
import { FoliageClearing } from "~/components/hero-atmosphere";
import { Section } from "~/components/section";

/** One large centered statement and what it introduces, with the hero's foliage around it again. */
export function Statement({
  id,
  title,
  description,
  mirrored,
  crop,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  /** Turns the foliage around, so two clearings on one page are not the same picture. */
  mirrored?: boolean;
  crop?: "top" | "low";
  children?: ReactNode;
}) {
  return (
    <Section labelledBy={id} className="relative isolate min-[1101px]:pt-34">
      <FoliageClearing mirrored={mirrored} crop={crop} />
      <h2
        id={id}
        className="mx-auto max-w-[17ch] text-center font-display text-[32px] leading-[1.12] font-semibold tracking-[-0.028em] text-balance text-foreground [&:lang(zh)]:max-w-none md:text-[44px] md:leading-[1.1]"
      >
        {title}
      </h2>
      {description ? (
        <p className="mx-auto mt-4 max-w-[46rem] text-center text-base leading-[1.55] text-balance text-muted-foreground sm:text-[17px]">
          {description}
        </p>
      ) : null}
      {children}
    </Section>
  );
}
