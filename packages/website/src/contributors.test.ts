import { describe, expect, it } from "vitest";
import {
  type GitHubContributor,
  SHOWN_CONTRIBUTOR_LIMIT,
  isContributors,
  summarizeContributors,
} from "./contributors";

function contributor(login: string, type = "User"): GitHubContributor {
  return {
    login,
    type,
    avatar_url: `https://avatars.githubusercontent.com/u/${login.length}?v=4`,
    html_url: `https://github.com/${login}`,
  };
}

describe("summarizeContributors", () => {
  it("counts and shows human contributors, without bots or the maintainer", () => {
    const summary = summarizeContributors([
      contributor("boudra"),
      contributor("cleiter"),
      contributor("github-actions[bot]", "Bot"),
      contributor("mcowger"),
    ]);

    expect(summary).toEqual({
      total: 2,
      shown: [
        {
          login: "cleiter",
          avatarUrl: "https://avatars.githubusercontent.com/u/7?v=4&s=96",
          htmlUrl: "https://github.com/cleiter",
        },
        {
          login: "mcowger",
          avatarUrl: "https://avatars.githubusercontent.com/u/7?v=4&s=96",
          htmlUrl: "https://github.com/mcowger",
        },
      ],
    });
  });

  it("keeps the full count while showing only the top contributors", () => {
    const list = Array.from({ length: 150 }, (_, index) => contributor(`person-${index}`));
    const summary = summarizeContributors(list);

    expect(summary.total).toBe(150);
    expect(summary.shown).toHaveLength(SHOWN_CONTRIBUTOR_LIMIT);
    expect(summary.shown[0].login).toBe("person-0");
  });

  it("produces a value the cache accepts", () => {
    expect(isContributors(summarizeContributors([contributor("cleiter")]))).toBe(true);
    expect(isContributors({ total: 1, shown: [{ login: "cleiter" }] })).toBe(false);
  });
});
