import { createFileRoute } from "@tanstack/react-router";
import { agentRouteOptions } from "~/components/agent-route";
import { MistralVibeDetails, MistralVibeDocsLink } from "~/components/mistral-vibe-details";

export const Route = createFileRoute("/{-$locale}/mistral-vibe")(
  agentRouteOptions("mistral-vibe", {
    heroNote: <MistralVibeDocsLink />,
    details: <MistralVibeDetails />,
  }),
);
