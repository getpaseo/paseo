// What the /grok page says beyond its hero. Every claim here comes from
// public-docs/providers/grok.md, so change the two together.

import { Brain, Gauge, GitFork, KeyRound, MessageCircle, RefreshCw } from "lucide-react";
import {
  ProviderDetails,
  ProviderDocsLink,
  type ProviderDetailFeature,
} from "~/components/provider-details";

const DOCS_PATH = "/docs/providers/grok";

const FEATURES: readonly ProviderDetailFeature[] = [
  {
    icon: KeyRound,
    titleKey: "agentPages.grok.details.signInTitle",
    descriptionKey: "agentPages.grok.details.signInDescription",
  },
  {
    icon: Brain,
    titleKey: "agentPages.grok.details.modelsTitle",
    descriptionKey: "agentPages.grok.details.modelsDescription",
  },
  {
    icon: MessageCircle,
    titleKey: "agentPages.grok.details.promptsTitle",
    descriptionKey: "agentPages.grok.details.promptsDescription",
  },
  {
    icon: GitFork,
    titleKey: "agentPages.grok.details.subagentsTitle",
    descriptionKey: "agentPages.grok.details.subagentsDescription",
  },
  {
    icon: RefreshCw,
    titleKey: "agentPages.grok.details.updatesTitle",
    descriptionKey: "agentPages.grok.details.updatesDescription",
  },
  {
    icon: Gauge,
    titleKey: "agentPages.grok.details.usageTitle",
    descriptionKey: "agentPages.grok.details.usageDescription",
  },
];

export function GrokBuildDocsLink() {
  return <ProviderDocsLink docsPath={DOCS_PATH} labelKey="agentPages.grok.docsLink" />;
}

export function GrokBuildDetails() {
  return (
    <ProviderDetails
      docsPath={DOCS_PATH}
      docsLinkKey="agentPages.grok.docsLink"
      titleKey="agentPages.grok.details.title"
      descriptionKey="agentPages.grok.details.description"
      features={FEATURES}
    />
  );
}
