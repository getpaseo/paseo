import type { ReactNode, RefObject } from "react";
import { Trans } from "react-i18next";
import { DownloadActions } from "./downloads";

export function Hero({
  eyebrow,
  title,
  subtitle,
  note,
  headlineRef,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  subtitle: ReactNode;
  note?: ReactNode;
  headlineRef: RefObject<HTMLHeadingElement | null>;
}) {
  return (
    <div className="pt-14 md:pt-36">
      {eyebrow ? <div className="mb-5 md:mb-6">{eyebrow}</div> : null}
      <h1
        ref={headlineRef}
        className="font-display text-4xl leading-[1.05] font-semibold tracking-[-0.025em] text-balance text-foreground md:text-6xl md:leading-[1.02]"
      >
        {title}
      </h1>
      <p className="mt-5 max-w-lg text-base leading-relaxed text-muted-foreground md:mt-6 md:text-lg">
        {subtitle}
      </p>
      {note ? <div className="mt-4">{note}</div> : null}
      <div className="mt-8 md:mt-10">
        <DownloadActions />
      </div>
    </div>
  );
}

const INTRO_COMPONENTS = { lead: <span className="text-foreground" /> };

/** What Paseo is, in one breath. */
export function Intro() {
  return (
    <section className="mt-20 md:mt-24 lg:mt-32">
      <p className="max-w-[46rem] font-display text-[22px] leading-[1.4] font-medium tracking-[-0.014em] text-balance text-muted-foreground sm:text-[28px] sm:leading-[1.38]">
        <Trans i18nKey="landing.intro" components={INTRO_COMPONENTS} />
      </p>
    </section>
  );
}
