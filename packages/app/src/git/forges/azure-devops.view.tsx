import { AzureDevOpsIcon } from "@/components/icons/azure-devops-icon";
import type { ClientForgeViewModule } from "@/git/client-forge-module";

export const azureDevOpsForgeView = {
  id: "azure-devops",
  icon: AzureDevOpsIcon,
  // Azure DevOps brand blue, legible on both light and dark surfaces.
  brandColor: {
    light: "#0078D4",
    dark: "#3393E0",
  },
} satisfies ClientForgeViewModule;
