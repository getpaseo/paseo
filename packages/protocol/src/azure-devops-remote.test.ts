import { describe, expect, it } from "vitest";
import { isAzureDevOpsHost, parseAzureDevOpsRemoteUrl } from "./azure-devops-remote.js";

describe("parseAzureDevOpsRemoteUrl", () => {
  const devAzureExpected = {
    organization: "acme",
    project: "Platform",
    repository: "web-api",
    host: "dev.azure.com",
    apiBaseUrl: "https://dev.azure.com/acme",
    webPath: "acme/Platform/_git/web-api",
    webUrl: "https://dev.azure.com/acme/Platform/_git/web-api",
  };

  it("parses the dev.azure.com https shape", () => {
    expect(parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/Platform/_git/web-api")).toEqual(
      devAzureExpected,
    );
  });

  it("parses a dev.azure.com https URL that repeats the organization as the user", () => {
    expect(
      parseAzureDevOpsRemoteUrl("https://acme@dev.azure.com/acme/Platform/_git/web-api"),
    ).toEqual(devAzureExpected);
  });

  it("drops a .git suffix", () => {
    expect(
      parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/Platform/_git/web-api.git"),
    ).toEqual(devAzureExpected);
  });

  it("decodes URL-encoded spaces in the project and repository", () => {
    expect(
      parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/My%20Project/_git/My%20Repo"),
    ).toMatchObject({ organization: "acme", project: "My Project", repository: "My Repo" });
  });

  it("parses the legacy visualstudio.com shape", () => {
    expect(
      parseAzureDevOpsRemoteUrl("https://acme.visualstudio.com/Platform/_git/web-api"),
    ).toEqual({
      ...devAzureExpected,
      host: "acme.visualstudio.com",
      apiBaseUrl: "https://acme.visualstudio.com",
      webPath: "Platform/_git/web-api",
      webUrl: "https://acme.visualstudio.com/Platform/_git/web-api",
    });
  });

  it("parses the legacy DefaultCollection shape", () => {
    expect(
      parseAzureDevOpsRemoteUrl(
        "https://acme.visualstudio.com/DefaultCollection/My%20Project/_git/My%20Repo.git",
      ),
    ).toEqual({
      organization: "acme",
      project: "My Project",
      repository: "My Repo",
      host: "acme.visualstudio.com",
      apiBaseUrl: "https://acme.visualstudio.com",
      webPath: "My%20Project/_git/My%20Repo",
      webUrl: "https://acme.visualstudio.com/My%20Project/_git/My%20Repo",
    });
  });

  it("parses the scp-form SSH shape", () => {
    expect(parseAzureDevOpsRemoteUrl("git@ssh.dev.azure.com:v3/acme/Platform/web-api")).toEqual(
      devAzureExpected,
    );
  });

  it("parses the ssh:// SSH shape with the default port written out", () => {
    expect(
      parseAzureDevOpsRemoteUrl("ssh://git@ssh.dev.azure.com:22/v3/acme/Platform/web-api"),
    ).toEqual(devAzureExpected);
  });

  it("decodes spaces in an SSH remote", () => {
    expect(
      parseAzureDevOpsRemoteUrl("git@ssh.dev.azure.com:v3/acme/My%20Project/web%20api"),
    ).toMatchObject({ organization: "acme", project: "My Project", repository: "web api" });
  });

  it("keeps a project name that itself contains a slash", () => {
    expect(
      parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/Group/Platform/_git/web-api"),
    ).toMatchObject({ organization: "acme", project: "Group/Platform", repository: "web-api" });
  });

  it("rejects remotes for other hosts and malformed Azure paths", () => {
    expect(parseAzureDevOpsRemoteUrl("https://github.com/acme/repo")).toBeNull();
    expect(parseAzureDevOpsRemoteUrl("git@github.com:acme/repo.git")).toBeNull();
    expect(parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/Platform")).toBeNull();
    expect(parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/_git/web-api")).toBeNull();
    expect(parseAzureDevOpsRemoteUrl("https://dev.azure.com/acme/_git")).toBeNull();
    expect(parseAzureDevOpsRemoteUrl("git@ssh.dev.azure.com:v3/acme/web-api")).toBeNull();
    expect(parseAzureDevOpsRemoteUrl("not a url")).toBeNull();
  });
});

describe("isAzureDevOpsHost", () => {
  it("recognizes the shared hosts and legacy organization subdomains", () => {
    expect(isAzureDevOpsHost("dev.azure.com")).toBe(true);
    expect(isAzureDevOpsHost("SSH.DEV.AZURE.COM.")).toBe(true);
    expect(isAzureDevOpsHost("acme.visualstudio.com")).toBe(true);
  });

  it("does not claim unrelated hosts", () => {
    expect(isAzureDevOpsHost("visualstudio.com")).toBe(false);
    expect(isAzureDevOpsHost("acme.visualstudio.com.evil.example")).toBe(false);
    expect(isAzureDevOpsHost("dev.azure.com.evil.example")).toBe(false);
  });
});
