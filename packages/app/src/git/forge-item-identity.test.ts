import { describe, expect, it } from "vitest";
import { forgeIdentityKey } from "./forge-item-identity";

describe("forgeIdentityKey", () => {
  it("keeps the number-only key for the workspace's own repository", () => {
    expect(
      forgeIdentityKey({ kind: "change_request", number: 1019 }, "DTSL/forms-backend-v2"),
    ).toBe("change_request:1019");
    expect(
      forgeIdentityKey(
        { kind: "change_request", number: 1019, projectPath: "dtsl/Forms-Backend-V2" },
        "DTSL/forms-backend-v2",
      ),
    ).toBe("change_request:1019");
  });

  it("names the repository for an item in another repository", () => {
    expect(
      forgeIdentityKey(
        { kind: "change_request", number: 164, projectPath: "DTSL/custom-ua-logger" },
        "DTSL/forms-backend-v2",
      ),
    ).toBe("change_request:dtsl/custom-ua-logger#164");
  });

  it("tells the same number in two repositories apart", () => {
    const own = forgeIdentityKey({ kind: "issue", number: 5 }, "acme/app");
    const other = forgeIdentityKey(
      { kind: "issue", number: 5, projectPath: "acme/lib" },
      "acme/app",
    );
    expect(own).not.toBe(other);
  });

  it("ignores an item's repository when the workspace's is unknown", () => {
    expect(forgeIdentityKey({ kind: "issue", number: 5, projectPath: "acme/lib" }, null)).toBe(
      "issue:5",
    );
  });

  it("never qualifies a GitLab or Gitea item by its repository", () => {
    expect(
      forgeIdentityKey(
        { kind: "issue", number: 27, forge: "gitea", projectPath: "gitea/acme" },
        "gitea/acme/paseo",
      ),
    ).toBe("issue:27");
    expect(
      forgeIdentityKey(
        { kind: "change_request", number: 9, forge: "gitlab", projectPath: "old-group/project" },
        "group/project",
      ),
    ).toBe("change_request:9");
  });
});
