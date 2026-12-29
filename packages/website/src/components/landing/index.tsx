import { motion, type Transition } from "framer-motion";
import * as React from "react";
import { HeroAtmosphere } from "~/components/hero-atmosphere";
import { HeroMockup } from "~/components/hero-mockup";
import { PAGE_CONTAINER_CLASS, PAGE_INSET_CLASS, PageHeaderBand } from "~/components/page-frame";
import { SiteFooter } from "~/components/site-footer";
import { HomepageBackingSection, SponsorShowcase } from "~/components/sponsorship";
import type { LandingData } from "./data";
import { AgentsSection } from "./internal/agents";
import { AutomationSection } from "./internal/automation";
import { ClosingSection } from "./internal/closing";
import { FAQSection } from "./internal/faq";
import { Hero, Intro } from "./internal/hero";
import { HubSection } from "./internal/hub";
import { MachinesSection } from "./internal/machines";
import { PhonesSection } from "./internal/phones";
import { PluginsSection } from "./internal/plugins";
import { PrinciplesSection } from "./internal/principles";
import { QuotesSection } from "./internal/quotes";
import "~/styles.css";

const MOCKUP_BELOW = { opacity: 0, y: 40 };
const MOCKUP_SETTLED = { opacity: 1, y: 0 };
const MOCKUP_ENTRANCE: Transition = { duration: 0.8, delay: 0.5, ease: "easeOut" };

export interface LandingPageProps {
  title: React.ReactNode;
  subtitle: React.ReactNode;
  data: LandingData;
  /** Rendered above the hero headline. */
  heroEyebrow?: React.ReactNode;
  /** Rendered under the hero subtitle. */
  heroNote?: React.ReactNode;
  /** A section of its own, directly after the introduction. */
  details?: React.ReactNode;
}

/** The homepage, and with its own words each agent's page. */
export function LandingPage({
  title,
  subtitle,
  data,
  heroEyebrow,
  heroNote,
  details,
}: LandingPageProps) {
  const headlineRef = React.useRef<HTMLHeadingElement>(null);
  const mockupRef = React.useRef<HTMLDivElement>(null);
  return (
    <div className="relative min-h-screen bg-background">
      <HeroAtmosphere headlineRef={headlineRef} mockupRef={mockupRef} />
      {/* Positioned, and after the atmosphere, so the page paints in front of it. */}
      <div className="relative overflow-x-clip">
        <PageHeaderBand />

        <main>
          <div className={`${PAGE_CONTAINER_CLASS} ${PAGE_INSET_CLASS}`}>
            <Hero
              eyebrow={heroEyebrow}
              title={title}
              subtitle={subtitle}
              note={heroNote}
              headlineRef={headlineRef}
            />
          </div>

          <motion.div
            initial={MOCKUP_BELOW}
            animate={MOCKUP_SETTLED}
            transition={MOCKUP_ENTRANCE}
            className="mt-14 md:mt-20 lg:mt-26"
          >
            <HeroMockup windowRef={mockupRef} />
          </motion.div>

          <div className={`${PAGE_CONTAINER_CLASS} ${PAGE_INSET_CLASS}`}>
            <Intro />
            {details}
            <AgentsSection />
            <SponsorShowcase />
            <PhonesSection />
            <MachinesSection />
            <PluginsSection plugins={data.plugins} />
            <AutomationSection />
            <HubSection />
            <QuotesSection />
            <PrinciplesSection />
            <HomepageBackingSection contributors={data.contributors} />
            <FAQSection />
            <ClosingSection />
          </div>
        </main>

        <SiteFooter sponsors={false} framed={false} />
      </div>
    </div>
  );
}
