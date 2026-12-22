import { Blocks, Compass, Gem, Lock, Merge, Puzzle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Point, PointGrid } from "~/components/section";
import { Statement } from "./statement";

const PRINCIPLES = [
  { icon: Lock, key: "private" },
  { icon: Compass, key: "independent" },
  { icon: Gem, key: "polished" },
  { icon: Merge, key: "unified" },
  { icon: Blocks, key: "composable" },
  { icon: Puzzle, key: "extensible" },
] as const;

export function PrinciplesSection() {
  const { t } = useTranslation();
  return (
    <Statement
      id="principles-heading"
      title={t("landing.philosophy.title")}
      description={t("landing.philosophy.description")}
      mirrored
    >
      <div className="mt-10 lg:mt-18">
        {" "}
        <PointGrid>
          {PRINCIPLES.map((principle) => (
            <Point
              key={principle.key}
              icon={principle.icon}
              title={t(`landing.philosophy.${principle.key}Title`)}
              description={t(`landing.philosophy.${principle.key}Description`)}
            />
          ))}
        </PointGrid>
      </div>{" "}
    </Statement>
  );
}
