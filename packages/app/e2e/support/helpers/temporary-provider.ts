import { test } from "../fixtures";
import { connectDaemonClient } from "./daemon-client-loader";

interface ProviderDefinition {
  extends: string;
  command?: string[];
}

interface ProviderConfigClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  patchDaemonConfig(patch: {
    providers?: Record<string, ProviderDefinition & { label: string }>;
    removeProviders?: string[];
  }): Promise<unknown>;
}

/** A `test` whose host has this provider, added for each test and removed after it. */
export function testWithProvider(
  { id, name }: { id: string; name: string },
  definition: ProviderDefinition,
) {
  return test.extend<{ addedProvider: void }>({
    addedProvider: [
      async ({ page: _page }, provide) => {
        const client = await connectDaemonClient<ProviderConfigClient>({
          clientIdPrefix: `${id}-e2e`,
        });
        try {
          await client.patchDaemonConfig({ providers: { [id]: { ...definition, label: name } } });
          await provide();
          await client.patchDaemonConfig({ removeProviders: [id] });
        } finally {
          await client.close();
        }
      },
      { auto: true },
    ],
  });
}
