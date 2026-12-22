import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Section, SectionHead, Stage } from "~/components/section";
import { useLocalizePath } from "~/i18n";

// The same work asked for in three ways.
const WAYS = [
  { kind: "mcp", example: <McpExample /> },
  { kind: "cli", example: <CliExample /> },
  { kind: "sdk", example: <SdkExample /> },
] as const;

export function AutomationSection() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <Section labelledBy="automation-heading">
      <SectionHead
        id="automation-heading"
        title={t("landing.automation.title")}
        description={t("landing.automation.description")}
      />
      <div className={`${PICTURE_GAP_CLASS} grid gap-x-3 gap-y-10 md:gap-y-3 xl:grid-cols-3`}>
        {WAYS.map(({ kind, example }) => (
          <div
            key={kind}
            className="grid grid-cols-[minmax(0,1fr)] gap-5.5 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] md:items-center md:gap-8 xl:grid-cols-[minmax(0,1fr)] xl:content-start xl:gap-5.5"
          >
            <Stage className="min-h-[256px] px-5.5 py-6">{example}</Stage>
            <div className="max-w-[26rem] text-[17px] leading-[1.45] sm:text-lg sm:leading-[1.45]">
              <h3 className="font-medium text-foreground">
                {t(`landing.automation.${kind}Title`)}
              </h3>
              <p className="mt-0.5 text-balance text-muted-foreground">
                {t(`landing.automation.${kind}Description`)}
              </p>
              <div className="mt-3.5 flex">
                <QuietLink href={localize(`/docs/${kind}`)}>
                  {t(`landing.automation.${kind}Docs`)}
                </QuietLink>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

const STARTED_AGENTS = ["Fix #412: relay handshake race", "Fix #417: menu bar icon on macOS"];

function McpExample() {
  const { t } = useTranslation();
  return (
    <div className="text-[13.5px] leading-normal text-foreground/90">
      <p className="ml-auto w-fit max-w-60 rounded-xl bg-surface-active px-3.5 py-2.5">
        {t("landing.automation.transcriptRequest")}
      </p>
      <p className="mt-4">{t("landing.automation.transcriptPlan")}</p>
      <ul className="mt-2.5 space-y-1 text-[13px] text-muted-foreground">
        {STARTED_AGENTS.map((title) => (
          <li key={title} className="truncate">
            <span className="mr-2 text-foreground">Create agent</span>
            {title}
          </li>
        ))}
      </ul>
      <p className="mt-4">{t("landing.automation.transcriptDone")}</p>
    </div>
  );
}

function Code({ children }: { children: ReactNode }) {
  return (
    <pre className="overflow-x-auto font-mono text-[11.5px] leading-[1.75] text-muted-foreground">
      {children}
    </pre>
  );
}

/** What the reader types or calls. */
function Said({ children }: { children: ReactNode }) {
  return <span className="text-foreground">{children}</span>;
}

/** Prompts, keywords and column names. */
function Aside({ children }: { children: ReactNode }) {
  return <span className="text-extra-muted-foreground">{children}</span>;
}

function CliExample() {
  return (
    <Code>
      <Aside>$</Aside> <Said>paseo run</Said> --no-wait <Aside>\</Aside>
      {"\n    --provider codex/gpt-5.6-sol "}
      <Aside>\</Aside>
      {'\n    "Fix issue #412 and add tests."\n'}
      <Said>✓ Started agent a7f3c2</Said>
      {"\n\n"}
      <Aside>$</Aside> <Said>paseo ls</Said>
      {"\n"}
      <Aside>{"AGENT   STATUS   TITLE"}</Aside>
      {"\na7f3c2  running  Fix issue #412 and…"}
    </Code>
  );
}

function SdkExample() {
  return (
    <Code>
      <Aside>const</Aside> agent = <Aside>await</Aside> client.agents.<Said>create</Said>
      {`({
  config: {
    provider: "codex/gpt-5.6-sol",
  },
  cwd: "/Users/me/dev/paseo",
  prompt: "Fix issue #412 and add tests.",
});

`}
      <Aside>await</Aside> agent.<Said>waitForFinish</Said>();
    </Code>
  );
}
