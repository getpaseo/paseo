import type { TabPresentationResolver } from "@/screens/workspace/tabs/tab-strip";

function EmptyIcon() {
  return null;
}

export function createTestTabPresentationResolver(
  labels: Record<string, string> = {},
): TabPresentationResolver {
  return (tab, render) => {
    const label = labels[tab.tabId] ?? `Tab ${tab.tabId}`;
    return render(
      {
        key: tab.key,
        kind: tab.kind,
        label,
        subtitle: "",
        tooltip: label,
        modified: false,
        showCloseButton: true,
        titleState: "ready",
        icon: EmptyIcon,
        statusBucket: null,
      },
      label,
    );
  };
}
