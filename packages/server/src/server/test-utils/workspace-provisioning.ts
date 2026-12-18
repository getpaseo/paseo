import { createDirectoryCheckout } from "../session/workspace-checkout/index.js";
import { createWorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { WorkspaceArchiveOperations } from "../workspace-archive-operations.js";

type ProvisioningOptions = Parameters<typeof createWorkspaceProvisioningService>[0];

export function createTestWorkspaceProvisioningService(
  options: Omit<ProvisioningOptions, "withDirectoryCheckout">,
) {
  return createWorkspaceProvisioningService({
    ...options,
    withDirectoryCheckout: createDirectoryCheckout({
      operations: new WorkspaceArchiveOperations(),
      isDirectory: options.isDirectory,
    }),
  });
}
