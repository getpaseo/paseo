import { createFileRoute, Outlet, useLocation } from "@tanstack/react-router";
import { useState } from "react";
import { DocsOutline } from "~/components/docs-outline";
import { DocsMobileHeader, DocsSidebar } from "~/components/docs-sidebar";
import { GoldSponsorsRail, SponsorsSection } from "~/components/sponsorship";
import { sponsorsInTier } from "~/data/sponsors";
import { getDoc } from "~/docs";
import { splitLocalePath, useLocale } from "~/i18n";
import "~/styles.css";

export const Route = createFileRoute("/{-$locale}/docs")({
  component: DocsLayout,
});

function DocsLayout() {
  const locale = useLocale();
  const pathname = splitLocalePath(useLocation().pathname).path;
  const slug = pathname === "/docs" ? "" : pathname.slice("/docs/".length);
  const doc = getDoc(slug, locale);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  return (
    <div className="min-h-screen bg-background">
      <DocsMobileHeader open={mobileNavOpen} onOpenChange={setMobileNavOpen} />

      {/* The open drawer covers the page, which also leaves the keyboard's reach. */}
      <div className="max-w-[90rem] mx-auto flex items-start" inert={mobileNavOpen}>
        <DocsSidebar />

        {/* Main content */}
        <main className="flex-1 min-w-0 px-6 md:px-12 pt-8 lg:pt-10 pb-12">
          <div className="max-w-prose mx-auto">
            <Outlet />
            {/* Below xl the right rail is hidden, so the Gold sponsors move to the footer. */}
            <div className="pt-8 xl:hidden">
              <GoldSponsorsRail surface="docs-footer" />
            </div>
            <SponsorsSection surface="docs-footer" sponsors={sponsorsInTier("standard")} />
          </div>
        </main>

        {/* Right outline, with the Gold sponsors under it */}
        <aside className="hidden xl:flex flex-col sticky top-0 h-screen w-60 shrink-0 px-2 overflow-y-auto">
          {doc && <DocsOutline headings={doc.headings} />}
          <div className="shrink-0 pt-1 pr-4 pb-8 pl-3 first:pt-[42px]">
            <GoldSponsorsRail surface="docs-toc" />
          </div>
        </aside>
      </div>
    </div>
  );
}
