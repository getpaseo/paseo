import { ProjectConfigStore, type ProjectConfigFileObserver } from "../utils/paseo-config-file.js";

const UNWATCHED_TEST_FILE_OBSERVER: ProjectConfigFileObserver = {
  async subscribe() {
    throw new Error(
      "createTestProjectConfigStore does not watch files; pass a real or fake FileObserver to ProjectConfigStore directly",
    );
  },
};

export function createTestProjectConfigStore(): ProjectConfigStore {
  return new ProjectConfigStore({ fileObserver: UNWATCHED_TEST_FILE_OBSERVER });
}
