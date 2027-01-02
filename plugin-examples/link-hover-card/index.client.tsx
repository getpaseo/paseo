import type { PluginClientContext } from "@getpaseo/plugin/client";
import { GitHubCard } from "./client/github-card";

export default function contribute(client: PluginClientContext) {
  // Tested against the full URL, so anchor it to the host. A plain `github.com` would also match
  // `https://example.com/?next=github.com`.
  return client.addLinkHoverCard({
    id: "github",
    pattern: /^https:\/\/github\.com\/[^/]+\/[^/]+\/(?:pull|issues)\/\d+(?:[/?#]|$)/,
    Card: GitHubCard,
  });
}
