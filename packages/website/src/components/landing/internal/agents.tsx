import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AGENT_ICONS } from "~/components/agent-icons";
import { QuietLink } from "~/components/quiet-link";
import { Section, SectionHead, Split } from "~/components/section";
import { AGENT_PAGES } from "~/data/agent-pages";
import { useLocalizePath } from "~/i18n";

const FEATURED_AGENTS = [
  { name: "Claude Code", Icon: AGENT_ICONS["claude-code"] },
  { name: "Codex", Icon: AGENT_ICONS.codex },
  { name: "OpenCode", Icon: AGENT_ICONS.opencode },
  { name: "Pi", Icon: AGENT_ICONS.pi },
  { name: "OMP", Icon: AGENT_ICONS.omp },
  { name: "Cursor", Icon: AGENT_ICONS.cursor },
  { name: "Muse Code", Icon: AGENT_ICONS["muse-code"] },
  { name: "Antigravity", Icon: AGENT_ICONS.antigravity },
  { name: "Mistral Vibe", Icon: AGENT_ICONS["mistral-vibe"] },
] as const;

export function AgentsSection() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const text = useMemo(
    () => (
      <SectionHead
        id="agents-heading"
        title={t("landing.agents.title")}
        description={t("landing.agents.description")}
      >
        <QuietLink href={localize("/agents")}>
          {t("landing.agents.all", { count: AGENT_PAGES.length })}
        </QuietLink>
      </SectionHead>
    ),
    [localize, t],
  );
  return (
    <Section labelledBy="agents-heading">
      <Split text={text}>
        <ul className="grid grid-cols-2 gap-x-6 gap-y-7 sm:grid-cols-3 sm:gap-y-8.5">
          {FEATURED_AGENTS.map(({ name, Icon }) => (
            <li
              key={name}
              className="flex items-center gap-3 text-base font-medium whitespace-nowrap text-foreground xl:text-lg"
            >
              <Icon className="size-5.5 shrink-0 xl:size-6" />
              {name}
            </li>
          ))}
        </ul>
      </Split>
    </Section>
  );
}
