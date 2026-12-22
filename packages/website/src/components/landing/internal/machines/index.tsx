import { Laptop, type LucideIcon, Server, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Section, SectionHead, Stage } from "~/components/section";
import { useLocalizePath } from "~/i18n";
import { drawStreet, StreetPicture } from "./picture";
import { NARROW_STREET, WIDE_STREET } from "./street";

const WIDE = drawStreet(WIDE_STREET);
const NARROW = drawStreet(NARROW_STREET);

const PLACES = [
  { key: "laptop", icon: Laptop, href: "/download" },
  { key: "server", icon: Server, href: "/docs/installation#server-and-cli" },
  { key: "team", icon: Users, href: "/hub" },
] as const;

export function MachinesSection() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <Section labelledBy="machines-heading">
      <SectionHead
        id="machines-heading"
        title={t("landing.machines.title")}
        description={t("landing.machines.description")}
      />
      <div className={PICTURE_GAP_CLASS}>
        <Stage>
          <div role="img" aria-label={t("landing.machines.pictureLabel")}>
            <StreetPicture drawn={WIDE} className="hidden lg:block" />
            <StreetPicture drawn={NARROW} className="mx-auto max-w-[480px] lg:hidden" />
          </div>
        </Stage>
      </div>
      <div className={`${PICTURE_GAP_CLASS} grid gap-3 lg:grid-cols-3`}>
        {PLACES.map(({ key, icon, href }) => (
          <PlaceCard
            key={key}
            icon={icon}
            title={t(`landing.machines.${key}Title`)}
            description={t(`landing.machines.${key}Description`)}
            href={localize(href)}
            cta={t(`landing.machines.${key}Cta`)}
          />
        ))}
      </div>
    </Section>
  );
}

function PlaceCard({
  icon: Icon,
  title,
  description,
  href,
  cta,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  href: string;
  cta: string;
}) {
  return (
    <div className="flex flex-col items-start rounded-2xl bg-card p-6">
      <Icon aria-hidden="true" className="size-5 text-muted-foreground" strokeWidth={1.5} />
      <h3 className="mt-4.5 text-[17px] font-medium text-foreground">{title}</h3>
      <p className="mt-1.5 mb-5 text-base leading-normal text-pretty text-muted-foreground">
        {description}
      </p>
      <div className="mt-auto flex">
        <QuietLink href={href}>{cta}</QuietLink>
      </div>
    </div>
  );
}
