// What the /mistral-vibe page says beyond its hero. Every claim here comes from
// public-docs/providers/mistral-vibe.md, so change the two together.

import { Brain, Gauge, History, KeyRound, MessageCircle, SquareSlash } from "lucide-react";
import {
  ProviderDetails,
  ProviderDocsLink,
  type ProviderDetailFeature,
} from "~/components/provider-details";

const DOCS_PATH = "/docs/providers/mistral-vibe";

const FEATURES: readonly ProviderDetailFeature[] = [
  {
    icon: KeyRound,
    titleKey: "agentPages.mistral-vibe.details.signInTitle",
    descriptionKey: "agentPages.mistral-vibe.details.signInDescription",
  },
  {
    icon: Brain,
    titleKey: "agentPages.mistral-vibe.details.thinkingTitle",
    descriptionKey: "agentPages.mistral-vibe.details.thinkingDescription",
  },
  {
    icon: MessageCircle,
    titleKey: "agentPages.mistral-vibe.details.questionsTitle",
    descriptionKey: "agentPages.mistral-vibe.details.questionsDescription",
  },
  {
    icon: SquareSlash,
    titleKey: "agentPages.mistral-vibe.details.commandsTitle",
    descriptionKey: "agentPages.mistral-vibe.details.commandsDescription",
  },
  {
    icon: History,
    titleKey: "agentPages.mistral-vibe.details.sessionsTitle",
    descriptionKey: "agentPages.mistral-vibe.details.sessionsDescription",
  },
  {
    icon: Gauge,
    titleKey: "agentPages.mistral-vibe.details.usageTitle",
    descriptionKey: "agentPages.mistral-vibe.details.usageDescription",
  },
];

export function MistralVibeDocsLink() {
  return <ProviderDocsLink docsPath={DOCS_PATH} labelKey="agentPages.mistral-vibe.docsLink" />;
}

export function MistralVibeDetails() {
  return (
    <ProviderDetails
      docsPath={DOCS_PATH}
      docsLinkKey="agentPages.mistral-vibe.docsLink"
      titleKey="agentPages.mistral-vibe.details.title"
      descriptionKey="agentPages.mistral-vibe.details.description"
      features={FEATURES}
    />
  );
}
