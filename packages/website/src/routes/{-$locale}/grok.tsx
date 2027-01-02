import { createFileRoute } from "@tanstack/react-router";
import { agentRouteOptions } from "~/components/agent-route";
import { GrokBuildDetails, GrokBuildDocsLink } from "~/components/grok-build-details";

export const Route = createFileRoute("/{-$locale}/grok")(
  agentRouteOptions("grok", {
    heroNote: <GrokBuildDocsLink />,
    details: <GrokBuildDetails />,
  }),
);
